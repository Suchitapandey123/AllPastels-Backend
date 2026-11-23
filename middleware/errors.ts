import type { Request, Response, NextFunction } from "express";

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({ success: false, message: "Not found" });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err !== null && typeof err === "object") {
    const e = err as { type?: unknown };
    if (e.type === "entity.parse.failed") {
      res.status(400).json({ success: false, message: "Malformed JSON body" });
      return;
    }
    if (e.type === "entity.too.large") {
      res.status(413).json({ success: false, message: "Request body too large" });
      return;
    }
  }

  const message = err instanceof Error ? err.message : "Internal server error";
  console.error("[error]", message);
  res.status(500).json({ success: false, message: "Internal server error" });
}