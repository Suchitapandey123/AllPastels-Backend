import type { AuthClaims } from "./auth";
declare global {
  namespace Express {
    interface Request {
      user?: AuthClaims;
    }
  }
}
export {};