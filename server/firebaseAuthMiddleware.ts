import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  FirebaseTokenVerificationError,
  type FirebaseIdentity,
  verifyFirebaseIdToken,
} from "./firebaseTokenVerifier";

export interface AuraAuthenticatedRequest extends Request {
  auraUser?: FirebaseIdentity;
}

export interface FirebaseAuthMiddlewareOptions {
  required?: boolean;
  verifyToken?: (token: string) => Promise<FirebaseIdentity>;
}

export function createFirebaseAuthMiddleware(
  options: FirebaseAuthMiddlewareOptions = {}
): RequestHandler {
  const required = options.required ?? false;
  const verifyToken = options.verifyToken ?? verifyFirebaseIdToken;

  return async (req: Request, res: Response, next: NextFunction) => {
    const authorization = req.header("authorization");
    if (!authorization) {
      if (required) {
        return res.status(401).json({
          error: "Accesso richiesto. Accedi con il tuo account Google.",
          code: "AUTH_REQUIRED",
        });
      }
      return next();
    }

    const match = /^Bearer\s+([^\s]+)$/i.exec(authorization.trim());
    if (!match) {
      return res.status(401).json({
        error: "Intestazione di autenticazione non valida.",
        code: "AUTH_INVALID",
      });
    }

    try {
      const identity = await verifyToken(match[1]);
      (req as AuraAuthenticatedRequest).auraUser = identity;
      return next();
    } catch (error) {
      const unavailable =
        error instanceof FirebaseTokenVerificationError && error.status === 503;
      return res.status(unavailable ? 503 : 401).json({
        error: unavailable
          ? "Verifica account temporaneamente non disponibile. Riprova."
          : "Sessione non valida o scaduta. Accedi nuovamente.",
        code: unavailable ? "AUTH_UNAVAILABLE" : "AUTH_INVALID",
      });
    }
  };
}
