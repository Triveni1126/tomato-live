// OpenAPI description, shown at /docs.
const str = { type: 'string' };
const num = { type: 'number' };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const point = obj({ lat: num, lng: num });
const json = (schema, example) => ({ required: true, content: { 'application/json': { schema, example } } });
const param = (name, where = 'path') => ({ name, in: where, required: true, schema: str });

function operation(summary, { body, params = [], open = false, ok = 200 } = {}) {
  const responses = {
    [ok]: { description: 'Success' },
    400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    401: { description: 'Not authenticated' },
    403: { description: 'Not allowed' },
    404: { description: 'Not found' },
    409: { description: 'Conflicts with current state' },
  };
  return { summary, parameters: params, requestBody: body, responses, security: open ? [] : [{ bearer: [] }] };
}

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '1.0.0', description: 'Order dispatch and live tracking backend' },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Error: obj({ error: obj({ code: str, message: str, details: { type: 'array', items: {} } }, ['code', 'message']) }) },
  },
  paths: {
    '/api/auth/register': { post: operation('Create a customer, restaurant or rider', { open: true, ok: 201, body: json(obj({ email: str, password: str, role: str, location: point }, ['email', 'password', 'role'])) }) },
    '/api/auth/login': { post: operation('Log in and get a JWT', { open: true, body: json(obj({ email: str, password: str })) }) },
    '/api/orders': { post: operation('Place an order (customer)', {
      ok: 201, params: [param('Idempotency-Key', 'header')],
      body: json(obj({ restaurant_id: str, items: { type: 'array', items: obj({ name: str, qty: num, price: num }, ['name']) }, drop: point }, ['restaurant_id', 'items']),
        { restaurant_id: 'res_…', items: [{ name: 'Dosa', qty: 2, price: 80 }] }),
    }) },
    '/api/orders/{id}': { get: operation('Get one order', { params: [param('id')] }) },
    '/api/orders/{id}/status': { post: operation('Move the order through its states', { params: [param('id')], body: json(obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } })) }) },
    '/api/orders/{id}/track': { get: operation('Live tracking (Server-Sent Events: snapshot, status, location). ?token= also works', { params: [param('id')] }) },
    '/api/riders/{id}/location': { post: operation('Rider location ping', { params: [param('id')], body: json(point, { lat: 13.6288, lng: 79.4192 }) }) },
    '/api/riders/{id}/offers': { get: operation('Pending offers for a rider', { params: [param('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: operation('Accept an offer within 30 seconds', { params: [param('id'), param('offerId')] }) },
    '/api/payments/webhook': { post: operation('Signed payment webhook', { open: true, params: [param('X-Signature', 'header')], body: json(obj({ id: str, type: str, data: obj({ order_id: str, amount: num }) })) }) },
    '/api/support/ask': { post: operation('Ask where an order is or why it is late', { body: json(obj({ question: str, order_id: str }, ['question']), { question: 'Why is my order late?' }) }) },
    '/api/admin/delays': { get: operation('Delay reasons for open orders (admin)') },
    '/api/eval/actors': { post: operation('Test hook (only when ENABLE_EVAL=true)', { open: true, ok: 201, body: json(obj({ riders: num, restaurants: num, customers: num, near: point, rider_capacity: num }), { riders: 2, restaurants: 1, customers: 1, near: { lat: 13.6288, lng: 79.4192 }, rider_capacity: 2 }) }) },
  },
};
