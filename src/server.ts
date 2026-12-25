import { app } from "./app.js";
import { prisma } from "./config/database.js";
import { env } from "./config/env.js";
import { expireStaleOrders } from "./modules/checkout/payment.service.js";

const server = app.listen(env.PORT, () => {
  console.info(`Backend API listening on port ${env.PORT}`);
});

// Unpaid online orders hold stock; release it once their reservation window has passed.
const expiryTimer = setInterval(() => {
  expireStaleOrders().catch((error) => console.error("Failed to expire stale orders", error));
}, 5 * 60 * 1000);
expiryTimer.unref();

let isShuttingDown = false;

async function shutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.info(`Received ${signal}; shutting down`);
  clearInterval(expiryTimer);
  // Hosting platforms kill the process after a grace period; don't hang on keep-alive sockets.
  setTimeout(() => {
    console.error("Forcing shutdown after timeout");
    process.exit(1);
  }, 10_000).unref();

  server.close(async (error) => {
    try {
      await prisma.$disconnect();
    } catch (disconnectError) {
      console.error("Failed to disconnect from the database", disconnectError);
      process.exitCode = 1;
    }
    if (error) {
      console.error("Failed to close the HTTP server", error);
      process.exitCode = 1;
    }
  });
  server.closeIdleConnections();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection", reason);
});
