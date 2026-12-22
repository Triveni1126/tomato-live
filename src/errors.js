// Every error leaves the API as { "error": { "code", "message", "details"? } }.
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export const notFound = (what) => new ApiError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = () => new ApiError(403, 'FORBIDDEN', 'You are not allowed to do this');
export const conflict = (code, message) => new ApiError(409, code, message);

export function errorHandler(err, req, res, _next) {
  let { status = 500, code = 'INTERNAL_ERROR', message, details } = err;
  if (err.name === 'ZodError') {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Invalid request';
    details = err.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
  } else if (err.type === 'entity.parse.failed') {
    code = 'BAD_JSON';
    message = 'Request body is not valid JSON';
  } else if (status >= 500) {
    console.error(err);
    code = 'INTERNAL_ERROR';
    message = 'Something went wrong';
  } else if (!(err instanceof ApiError)) {
    code = 'BAD_REQUEST';
  }
  res.status(status).json({ error: { code, message, details } });
}
