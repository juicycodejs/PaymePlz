const MESSAGES = {
  insufficient_funds: "You do not have enough money for this.",
  account_not_found: "Nobody has an account with that email.",
  gateway_unavailable: "Razorpay did not answer. Nothing is lost: try the same thing again.",
  gateway_rejected: "Razorpay refused this request.",
  too_many_attempts: "Too many attempts. Wait a minute, then try again.",
  internal_error: "Something went wrong on our side. Try the same thing again.",
};

export async function request(method, path, body, headers = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: { ...(body && { "Content-Type": "application/json" }), ...headers },
      ...(body && { body: JSON.stringify(body) }),
    });
  } catch {
    throw Object.assign(new Error("No connection. Try the same thing again."), { unknown: true });
  }
  if (response.status === 204) return null;
  // Something between us and the server, such as a proxy, may answer with a web page.
  const result = await response.json().catch(() => null);
  if (response.ok && result) return result;
  const code = result?.code ?? "internal_error";
  throw Object.assign(new Error(MESSAGES[code] ?? result.message), {
    code,
    // After one of these, the request may or may not have worked.
    unknown: response.status >= 500 || !result,
  });
}

const unfinished = new Map();

/**
 * Sends a request that moves money. If we never learn the result and the user tries
 * the same thing again, it goes out with the same key, so the money moves only once.
 */
export async function requestOnce(path, body) {
  const id = JSON.stringify([path, body]);
  const key = unfinished.get(id) ?? crypto.randomUUID();
  unfinished.set(id, key);
  try {
    const result = await request("POST", path, body, { "Idempotency-Key": key });
    unfinished.delete(id);
    return result;
  } catch (error) {
    if (!error.unknown) unfinished.delete(id);
    throw error;
  }
}
