export interface AuthClaims {
  sub: string;            // user id
  emailVerified: boolean;
  tv: number;
  aud: "app" | "admin";
  iat?: number;
  exp?: number;
}
