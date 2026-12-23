interface Env {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
  // Workers AI embeddings binding (@cf/baai/bge-m3, 1,024 dimensions).
  AI: Ai;
  // Local-only switch: "test" uses the deterministic embedder (no AI call).
  EMBEDDER?: string;
  // Node-side scripts use these; the Worker never reads an owner URL.
  DATABASE_URL?: string;
  DATABASE_URL_ENTERPRISE?: string;
}

declare module "*?raw" {
  const content: string;
  export default content;
}
