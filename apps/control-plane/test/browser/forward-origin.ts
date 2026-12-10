import { createConnection, createServer, type Server } from "node:net";

// The browsers open https://localhost:<port>, the origin that a person uses,
// so the console's exact-origin check is the real one. Inside the test
// container that address is forwarded to the control plane over the internal
// browser network.

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port }, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function forwarder(targetHost: string, targetPort: number): Server {
  return createServer((client) => {
    const upstream = createConnection({ host: targetHost, port: targetPort });
    client.pipe(upstream).pipe(client);
    const close = (): void => {
      client.destroy();
      upstream.destroy();
    };
    client.once("error", close);
    upstream.once("error", close);
    client.once("close", close);
    upstream.once("close", close);
  });
}

export default async function forwardOrigin(): Promise<() => Promise<void>> {
  const origin = new URL(process.env.REMOTEOPS_BROWSER_TEST_ORIGIN ?? "");
  const target = /^([a-z][a-z0-9-]*):([1-9][0-9]{0,4})$/.exec(
    process.env.REMOTEOPS_BROWSER_TEST_TARGET ?? "",
  );
  if (target?.[1] === undefined || target[2] === undefined) {
    throw new Error("REMOTEOPS_BROWSER_TEST_TARGET must be <service>:<port>");
  }
  const port = Number(origin.port);
  const servers: Server[] = [];
  // A browser may resolve localhost to either loopback address.
  for (const host of ["127.0.0.1", "::1"]) {
    const server = forwarder(target[1], Number(target[2]));
    await listen(server, host, port);
    servers.push(server);
  }
  return async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  };
}
