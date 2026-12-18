import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createAgentControlPlugin } from "./control/control-server";

export default defineConfig({
  plugins: [react(), createAgentControlPlugin()],
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5180,
    strictPort: true,
  },
});
