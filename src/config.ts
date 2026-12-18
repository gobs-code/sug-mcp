export const ignored = new Set([
  ".git",
  ".sug",
  "node_modules",
  "dist",
  "build",
  ".venv",
  "__pycache__",
]);
export const defaults = {
  maxTokens: 4000,
  halfLifeDays: 30,
  confidenceFloor: 0.25,
  maxFileBytes: 2097152,
};
