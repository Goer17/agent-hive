import crypto from "node:crypto";
import type net from "node:net";
import type { Request } from "express";
import type { TransportKind } from "../types.js";
import { timingSafeStringEqual } from "./crypto.js";

export const INTERNAL_SSH_HEADER = "x-hive-internal-ssh";
export const INTERNAL_SSH_SECRET = crypto.randomBytes(32).toString("hex");

const activeTunnelPorts = new Map<number, string>();

export function registerSshTunnelSocket(socket: net.Socket, clientIp: string): void {
  const port = socket.localPort;
  if (!port) return;
  activeTunnelPorts.set(port, clientIp);
  socket.once("close", () => {
    activeTunnelPorts.delete(port);
  });
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

export function requestTransport(request: Request): TransportKind {
  const internalHeader = request.header(INTERNAL_SSH_HEADER);
  if (
    internalHeader &&
    isLoopbackAddress(request.socket?.remoteAddress) &&
    timingSafeStringEqual(internalHeader, INTERNAL_SSH_SECRET)
  ) {
    return "ssh";
  }

  const remotePort = request.socket?.remotePort;
  if (remotePort && isLoopbackAddress(request.socket?.remoteAddress) && activeTunnelPorts.has(remotePort)) {
    return "ssh";
  }

  return "http";
}

export function clientIpFromRequest(request: Request): string | null {
  const remotePort = request.socket?.remotePort;
  if (remotePort && isLoopbackAddress(request.socket?.remoteAddress)) {
    const tunnelIp = activeTunnelPorts.get(remotePort);
    if (tunnelIp) return tunnelIp;
  }
  const ip = request.ip || request.socket?.remoteAddress || null;
  if (!ip) return null;
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}
