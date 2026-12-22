// AI support. The model (if configured) only CHOOSES which tools to call.
// The answer text is built by code from the tool results, so it cannot invent a status.
import { pool } from './db.js';
import { config } from './config.js';
import { notFound } from './errors.js';
import { etaFor } from './tracking.js';
import { loadOrder } from './orders.js';
import { PREP_MINUTES } from './geo.js';

const minutes = (from, to = Date.now()) => Math.max(0, Math.round((to - new Date(from).getTime()) / 60000));

async function ownOrder(userId, orderId) {
  const order = await loadOrder(orderId);
  if (order.customer_id !== userId) throw notFound('Order'); // do not reveal other people's orders
  return order;
}

// Delay classification, from the order's real timestamps.
export async function classifyDelay(order) {
  const { rows } = await pool.query('SELECT event, at FROM order_events WHERE order_id = $1 ORDER BY id', [order.id]);
  const at = Object.fromEntries(rows.map((r) => [r.event, r.at]));
  const result = (code, detail) => ({ code, detail });
  switch (order.status) {
    case 'PLACED':
      if (!order.paid) return result('PAYMENT_PENDING', 'We have not received your payment confirmation yet.');
      return minutes(at.PLACED) > 5
        ? result('RESTAURANT_NOT_ACCEPTING', 'The restaurant has not accepted the order yet.')
        : result('NONE', 'There is no delay so far.');
    case 'ACCEPTED':
      return minutes(at.ACCEPTED) > PREP_MINUTES
        ? result('KITCHEN_SLOW', `The kitchen has been preparing for ${minutes(at.ACCEPTED)} minutes.`)
        : result('NONE', 'The food is being prepared within the usual time.');
    case 'READY':
      if (!order.rider_id) {
        return minutes(at.READY) >= 2
          ? result('NO_RIDER_AVAILABLE', 'The food is ready but no nearby rider has accepted yet.')
          : result('NONE', 'The food is ready and we are finding a rider.');
      }
      return minutes(at.READY) > 10
        ? result('RIDER_SLOW_PICKUP', 'A rider is assigned but has not picked up the food yet.')
        : result('NONE', 'A rider is on the way to the restaurant.');
    case 'PICKED_UP':
      return minutes(at.PICKED_UP) > 30
        ? result('TRAVEL_SLOW', 'The ride is taking longer than expected.')
        : result('NONE', 'The food is on its way.');
    default:
      return result('NONE', 'This order is closed.');
  }
}

export const tools = {
  async get_order_status(userId, orderId) {
    const order = await ownOrder(userId, orderId);
    return {
      order_id: order.id, status: order.status, paid: order.paid,
      rider_assigned: Boolean(order.rider_id), eta_seconds: await etaFor(order),
    };
  },
  async get_delay_reason(userId, orderId) {
    return classifyDelay(await ownOrder(userId, orderId));
  },
};

const STATUS_TEXT = {
  PLACED: 'has been placed and is waiting for the restaurant',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

async function chooseToolsWithLlm(question) {
  const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.llmApiKey}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(6000),
    body: JSON.stringify({
      model: config.llmModel,
      temperature: 0,
      tool_choice: 'required',
      messages: [
        { role: 'system', content: 'You route food-delivery support questions. Call the tools needed to answer. For "why" or lateness questions call both.' },
        { role: 'user', content: question },
      ],
      tools: Object.keys(tools).map((name) => ({
        type: 'function',
        function: {
          name,
          description: name === 'get_order_status' ? 'Current status and ETA of the order' : 'Why the order is delayed',
          parameters: { type: 'object', properties: {} },
        },
      })),
    }),
  });
  if (!res.ok) throw new Error(`LLM returned ${res.status}`);
  const data = await res.json();
  const names = (data.choices[0].message.tool_calls ?? []).map((c) => c.function.name);
  return names.filter((n) => Object.hasOwn(tools, n));
}

export async function ask(userId, question, orderId) {
  if (!orderId) {
    const { rows } = await pool.query(
      'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [userId]);
    if (!rows[0]) return { answer: 'You do not have any orders yet.', order_id: null, status: null, tool_calls: [], source: 'rules' };
    orderId = rows[0].id;
  }

  let chosen = [];
  let source = 'rules';
  if (config.llmApiKey && config.llmModel) {
    try {
      chosen = await chooseToolsWithLlm(question);
      if (chosen.length) source = 'llm';
    } catch (err) {
      console.error('LLM unavailable, using rules:', err.message);
    }
  }
  if (/why|late|delay|long|slow/i.test(question)) chosen.push('get_delay_reason');
  chosen = [...new Set(['get_order_status', ...chosen])]; // status is always looked up

  const results = {};
  for (const name of chosen) results[name] = await tools[name](userId, orderId);

  const { status, eta_seconds: eta, rider_assigned: assigned } = results.get_order_status;
  let answer = `Your order ${STATUS_TEXT[status]}.`;
  if (!['DELIVERED', 'CANCELLED'].includes(status)) {
    if (status === 'READY') answer += assigned ? ' A rider has been assigned.' : ' We are still finding a rider.';
    answer += ` Estimated arrival is in about ${Math.max(1, Math.round(eta / 60))} minutes.`;
  }
  if (results.get_delay_reason) answer += ` ${results.get_delay_reason.detail}`;
  return { answer, order_id: orderId, status, delay: results.get_delay_reason ?? null, tool_calls: chosen, source };
}
