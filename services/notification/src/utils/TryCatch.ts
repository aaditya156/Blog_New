import { Request, Response, NextFunction } from "express";

type ControllerFunction = (
  req: any,
  res: Response,
  next: NextFunction
) => Promise<any>;

export const TryCatch =
  (fn: ControllerFunction) =>
  (req: Request, res: Response, next: NextFunction) => {
    return Promise.resolve(fn(req, res, next)).catch(next);
  };
