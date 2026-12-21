import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
	const migrations = await readD1Migrations("./migrations");
	return {
		plugins: [
			cloudflareTest({
				wrangler: { configPath: "./wrangler.example.jsonc" },
				miniflare: {
					bindings: {
						TEST_MIGRATIONS: migrations,
						OWLEE_WEBHOOK_SECRET: "owlee-secret",
						OWLEE_API_TOKEN: "owl_test",
						ORBIT_API_TOKEN: "orbit_test",
						ORBIT_CHAT_WEBHOOK_URL: "https://orbit.example.com/api/v1/hooks/chat/wh1/hooksecret",
						ORBIT_CHAT_SIGNING_SECRET: "chat-secret",
						GITHUB_WEBHOOK_SECRET: "github-secret",
					},
				},
			}),
		],
		test: { setupFiles: ["./test/setup.ts"] },
	};
});
