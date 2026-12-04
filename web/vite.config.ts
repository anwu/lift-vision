import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535
    ? parsed
    : fallback;
}

export default defineConfig(({ mode }) => {
  // Merge repo root .env, app .env (apps/lift-vision/.env), and web .env; shell env overrides all.
  const env = {
    ...loadEnv(mode, "../../..", "LIFT_VISION_"),
    ...loadEnv(mode, "..", "LIFT_VISION_"),
    ...loadEnv(mode, ".", "LIFT_VISION_"),
  };

  const webHost = env.LIFT_VISION_WEB_HOST?.trim() || "127.0.0.1";
  const webPort = parsePort(env.LIFT_VISION_WEB_PORT, 5175);
  const backendHost = env.LIFT_VISION_BACKEND_HOST?.trim() || "127.0.0.1";
  const backendPort = parsePort(env.LIFT_VISION_BACKEND_PORT, 8742);
  const allowTunnel = env.LIFT_VISION_ALLOW_TUNNEL_HOSTS === "true";

  // Wildcard bind addresses cannot be dialed directly as proxy targets on Windows.
  const proxyTargetHost =
    backendHost === "0.0.0.0" || backendHost === "::" ? "127.0.0.1" : backendHost;

  return {
    plugins: [react(), tailwindcss()],
    server: {
      host: webHost,
      port: webPort,
      strictPort: true,
      allowedHosts: allowTunnel ? true : undefined,
      proxy: {
        "/api": {
          target: `http://${proxyTargetHost}:${backendPort}`,
          changeOrigin: true,
        },
      },
    },
  };
});
