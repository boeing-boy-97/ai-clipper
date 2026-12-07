export class AppError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const badRequest = (m: string, d?: unknown) => new AppError(400, "bad_request", m, d);
export const unauthorized = (m = "Authentication required") => new AppError(401, "unauthorized", m);
export const forbidden = (m = "You do not have access to this resource") =>
  new AppError(403, "forbidden", m);
export const notFound = (m = "Resource not found") => new AppError(404, "not_found", m);
export const conflict = (m: string) => new AppError(409, "conflict", m);
export const tooMany = (m = "Too many requests") => new AppError(429, "rate_limited", m);
export const serverError = (m = "Something went wrong") => new AppError(500, "server_error", m);
export const serviceUnavailable = (m = "Service temporarily unavailable") => new AppError(503, "service_unavailable", m);
