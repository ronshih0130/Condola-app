// Extend OpenNext's global Worker environment. Production has no binding.
interface CloudflareEnv {
  HYPERDRIVE_ENABLED?: string;
  HYPERDRIVE?: { readonly connectionString: string };
}
