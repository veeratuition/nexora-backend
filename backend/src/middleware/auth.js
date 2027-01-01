import jwt from "jsonwebtoken";

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "AUTH_REQUIRED" });

  try {
    req.user = jwt.verify(token, process.env.JWT_ACCESS_SECRET, {
      issuer: "nexora-api",
      audience: "nexora-app"
    });
    next();
  } catch {
    return res.status(401).json({ error: "INVALID_OR_EXPIRED_TOKEN" });
  }
}
