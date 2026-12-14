export const JSONRPC_VERSION = '2.0' as const;

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export class JsonRpcRemoteError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(error: JsonRpcErrorObject) {
    super(`JSON-RPC error (${error.code}): ${error.message}`);
    this.name = 'JsonRpcRemoteError';
    this.code = error.code;
    this.data = error.data;
  }
}

export function createJsonRpcRequest(id: JsonRpcId, method: string, params?: unknown): JsonRpcRequest {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  };
}

export function createJsonRpcNotification(method: string, params?: unknown): JsonRpcNotification {
  return {
    jsonrpc: JSONRPC_VERSION,
    method,
    ...(params !== undefined ? { params } : {}),
  };
}

export function encodeJsonRpcLine(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

export function parseJsonRpcMessage(raw: string): JsonRpcMessage {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('JSON-RPC payload must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.jsonrpc !== JSONRPC_VERSION) {
    throw new Error(`Invalid jsonrpc version: ${String(obj.jsonrpc)}`);
  }
  return parsed as JsonRpcMessage;
}

export function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && !('method' in msg);
}
