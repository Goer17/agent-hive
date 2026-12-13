import { HOST, PORT, localAddresses } from "./config.js";
import { createApp } from "./app.js";
import { ensureAccessToken } from "./services/auth.service.js";
import { registerEmailNotificationHandler } from "./services/email.service.js";
import {
  setActiveHttpPort,
  shutdownSshServer,
  syncSshServer,
} from "./services/ssh.service.js";

const accessToken = ensureAccessToken();
registerEmailNotificationHandler();
const app = createApp();

const server = app.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : PORT;
  setActiveHttpPort(actualPort);

  void syncSshServer().then((ssh) => {
    const lines = [
      "",
      "  agent-hive",
      `  local    http://localhost:${actualPort}`,
      ...localAddresses().map((ip) => `  network  http://${ip}:${actualPort}`),
      ...(ssh.enabled && ssh.listening
        ? [`  ssh      ssh://hive@${ssh.host}:${ssh.port}`]
        : []),
      `  token    ${accessToken}`,
      "",
    ];
    console.log(lines.join("\n"));
  });
});

server.on("error", (error) => {
  console.error(`Unable to start agent-hive server: ${error.message}`);
  process.exitCode = 1;
});

function shutdown(): void {
  void shutdownSshServer().finally(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 3_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
