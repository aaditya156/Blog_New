import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../utils/env";

export interface AuthenticatedUser {
  _id: string;
  name?: string;
  email?: string;
  role?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

export const isAuth = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({
        success: false,
        message: "Please login to access notifications",
      });
      return;
    }

    const token = authHeader.split(" ")[1];
    const jwtSecret = getJwtSecret();

    const decoded = jwt.verify(token, jwtSecret) as {
      id?: string;
      _id?: string;
      name?: string;
      email?: string;
      role?: string;
    };

    const userId = decoded.id || decoded._id;
    if (!userId || typeof userId !== "string") {
      res.status(401).json({
        success: false,
        message: "Invalid token claims: missing user ID",
      });
      return;
    }

    req.user = {
      _id: userId,
      name: decoded.name,
      email: decoded.email,
      role: decoded.role,
    };

    next();
  } catch (error) {
    res.status(401).json({
      success: false,
      message: "Invalid or expired token",
    });
  }
};
