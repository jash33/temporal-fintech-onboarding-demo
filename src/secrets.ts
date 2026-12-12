// On EKS the pods get their credentials from AWS Secrets Manager at startup
// (via the IAM role bound to their service account), so no secret is ever
// written into a manifest or a CloudFormation template. Locally none of these
// variables are set and this does nothing.
export async function loadSecretsIntoEnv(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!env.TEMPORAL_API_KEY_SECRET && !env.DATABASE_SECRET) return;
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const sm = new SecretsManagerClient({});
  const read = async (id: string) => (await sm.send(new GetSecretValueCommand({ SecretId: id }))).SecretString ?? '';

  if (env.TEMPORAL_API_KEY_SECRET && !env.TEMPORAL_API_KEY) {
    env.TEMPORAL_API_KEY = (await read(env.TEMPORAL_API_KEY_SECRET)).trim();
  }
  if (env.DATABASE_SECRET && !env.DATABASE_URL) {
    // The secret RDS generates: {"username","password","host","port","dbname",...}
    const s = JSON.parse(await read(env.DATABASE_SECRET));
    const user = encodeURIComponent(s.username);
    const pass = encodeURIComponent(s.password);
    env.DATABASE_URL = `postgres://${user}:${pass}@${s.host}:${s.port}/${s.dbname ?? 'northwind'}?sslmode=require`;
  }
}
