/** 带 HTTP 状态码的错误；路由层捕获后统一转成 JSON 错误响应。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}