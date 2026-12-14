// Where to find Temporal. Locally: the dev server on localhost:7233.
// In the cloud: a Temporal Cloud namespace, authenticated with an API key
// (TLS is on whenever an API key is set). For Cloud, TEMPORAL_NAMESPACE is
// "<namespace>.<account>" and TEMPORAL_ADDRESS is the namespace endpoint
// "<namespace>.<account>.tmprl.cloud:7233".
export interface TemporalConfig {
  address: string;
  namespace: string;
  apiKey?: string;
}

export function temporalConfig(env: NodeJS.ProcessEnv = process.env): TemporalConfig {
  const apiKey = env.TEMPORAL_API_KEY || undefined;
  return {
    address: env.TEMPORAL_ADDRESS ?? 'localhost:7233',
    namespace: env.TEMPORAL_NAMESPACE ?? 'default',
    apiKey,
  };
}

/** Options shared by the worker's NativeConnection and the CLI's client Connection. */
export function connectionOptions(cfg: TemporalConfig) {
  return cfg.apiKey ? { address: cfg.address, apiKey: cfg.apiKey, tls: true } : { address: cfg.address };
}
