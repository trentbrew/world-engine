// Secrets aren't in wrangler.jsonc, so `wrangler types` can't see them.
interface Env {
	/** Optional: when set, blob PUTs require `Authorization: Bearer <token>`. */
	BLOB_WRITE_TOKEN?: string;
}
