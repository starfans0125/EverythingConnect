import { interpolateString, interpolateValue, scalarText, type Binding, type Inputs, type JsonSchema } from "@everything-connect/ir";

export interface HttpParameter {
  key: string;
  name: string;
  in: "query" | "path" | "header" | "cookie";
  style?: string;
  explode?: boolean;
}
export interface HttpInputMapping {
  parameters: HttpParameter[];
  body?: { key: string; mediaType: string };
}

function entries(value: unknown): [string, unknown][] | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined;
}

function percent(value: unknown): string {
  return encodeURIComponent(scalarText(value)).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function pathValue(parameter: HttpParameter, value: unknown): string {
  const style = parameter.style ?? "simple";
  const explode = parameter.explode ?? false;
  const object = entries(value);
  const values = object ? object.flatMap(([k, v]) => explode ? [percent(k) + "=" + percent(v)] : [percent(k), percent(v)]) :
    (Array.isArray(value) ? value : [value]).map(percent);
  const name = percent(parameter.name);
  const result = style === "label" ? "." + values.join(explode ? "." : ",") :
    style === "matrix" ? ";" + (explode && object ? values.join(";") :
      explode && Array.isArray(value) ? values.map(v => name + "=" + v).join(";") : name + "=" + values.join(",")) :
      values.join(",");
  if (result === "." || result === "..") throw new Error("Dot path segments are not valid parameters");
  return result;
}

function queryPairs(parameter: HttpParameter, value: unknown): [string, string][] {
  const { name } = parameter;
  const style = parameter.style ?? "form";
  const explode = parameter.explode ?? style === "form";
  const object = entries(value);
  if (style === "deepObject") {
    if (!object) throw new Error("deepObject expects an object: " + name);
    return object.map(([k, v]) => [name + "[" + k + "]", scalarText(v)]);
  }
  if (object) return explode ? object.map(([k, v]) => [k, scalarText(v)]) :
    [[name, object.flatMap(([k, v]) => [k, scalarText(v)]).join(",")]];
  if (!Array.isArray(value)) return [[name, scalarText(value)]];
  return explode ? value.map(v => [name, scalarText(v)]) :
    [[name, value.map(scalarText).join(style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",")]];
}

function headerValue(parameter: HttpParameter, value: unknown): string {
  const object = entries(value);
  return object ? object.flatMap(([k, v]) => parameter.explode ? [k + "=" + scalarText(v)] : [k, scalarText(v)]).join(",") :
    (Array.isArray(value) ? value : [value]).map(scalarText).join(",");
}

export function authorizationFor(binding: Binding<"http">, input: Inputs, schema?: JsonSchema): string | null {
  const headers = new Headers();
  for (const [name, value] of Object.entries(binding.headers ?? {})) {
    if (name.toLowerCase() === "authorization") headers.append(name, interpolateString(value, input));
  }
  const mapping = schema?.["x-ec-http"] as unknown as HttpInputMapping | undefined;
  for (const p of mapping?.parameters ?? []) {
    if (p.in === "header" && p.name.toLowerCase() === "authorization" && Object.hasOwn(input, p.key) && input[p.key] !== undefined) {
      headers.set(p.name, headerValue(p, input[p.key]));
    }
  }
  return headers.get("authorization");
}

export function fixedHttpOrigin(template: string): string {
  const authority = /^https?:\/\/[^/?#]+/i.exec(template)?.[0];
  if (!authority || authority.includes("{{")) throw new Error("URL must have a fixed HTTP origin");
  const url = new URL(authority);
  if (url.username || url.password) throw new Error("Invalid HTTP origin");
  return url.origin;
}

export function urlFor(template: string, input: Inputs, protocols: string[],
  encode: (value: unknown, key: string) => string = value => {
    const result = percent(value);
    if (result === "." || result === "..") throw new Error("Dot path segments are not valid parameters");
    return result;
  }): URL {
  const authority = /^[a-z]+:\/\/[^/?#]+/i.exec(template)?.[0];
  if (!authority || authority.includes("{{")) throw new Error("URL must have a fixed scheme and authority");
  const url = new URL(interpolateString(template, input, encode));
  if (!protocols.includes(url.protocol) || url.username || url.password) throw new Error("Invalid URL scheme or credentials in URL");
  return url;
}

export function prepareHttp(binding: Binding<"http">, input: Inputs, schema?: JsonSchema):
  { url: URL; method: string; headers: Headers; body?: string } {
  const mapping = schema?.["x-ec-http"] as unknown as HttpInputMapping | undefined;
  const pathParams = new Map(mapping?.parameters.filter(p => p.in === "path").map(p => [p.key, p]));
  const url = urlFor(binding.urlTemplate, input, ["http:", "https:"], (value, key) => {
    const param = pathParams.get(key);
    return pathValue(param ?? { name: key, key, in: "path" }, value);
  });
  const headers = new Headers(Object.entries(binding.headers ?? {}).map(([k, v]) => [k, interpolateString(v, input)]));
  const cookies: string[] = [];
  for (const param of mapping?.parameters ?? []) {
    if (!Object.hasOwn(input, param.key) || input[param.key] === undefined || param.in === "path") continue;
    const value = input[param.key];
    if (param.in === "query") for (const [k, v] of queryPairs(param, value)) url.searchParams.append(k, v);
    if (param.in === "cookie") for (const [k, v] of queryPairs(param, value)) cookies.push(percent(k) + "=" + percent(v));
    if (param.in === "header") headers.set(param.name, headerValue(param, value));
  }
  if (cookies.length) headers.set("cookie", [headers.get("cookie"), ...cookies].filter(Boolean).join("; "));
  const method = binding.method.toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new Error("Invalid HTTP method");
  let body: string | undefined;
  const mappedBody = mapping?.body;
  const value = mappedBody && Object.hasOwn(input, mappedBody.key) ? input[mappedBody.key] :
    interpolateValue(binding.bodyTemplate, input);
  if (value !== undefined) {
    if (method === "GET" || method === "HEAD") throw new Error(method + " does not support a request body");
    const mediaType = mappedBody?.mediaType ?? headers.get("content-type") ?? "application/json";
    headers.set("content-type", mediaType);
    if (mediaType === "application/x-www-form-urlencoded") {
      const fields = entries(value);
      if (!fields) throw new Error("Form request body must be an object");
      body = new URLSearchParams(fields.filter(([, v]) => v !== undefined).flatMap(([key, item]) =>
        queryPairs({ key, name: key, in: "query" }, item))).toString();
    } else if (mediaType.split(";")[0] === "application/json" || /\+json(?:;|$)/.test(mediaType)) {
      body = JSON.stringify(value);
    } else body = scalarText(value);
  }
  return { url, method, headers, body };
}

export async function fetchControlled(
  initialUrl: URL,
  init: { method: string; headers: Headers; body?: string },
  followMode: Binding<"http">["followRedirects"],
  signal: AbortSignal,
): Promise<Response> {
  const mode = followMode ?? "none";
  if (mode === "none") {
    return fetch(initialUrl, { ...init, signal, redirect: "error" });
  }
  let currentUrl = initialUrl;
  let currentMethod = init.method;
  let currentBody = init.body;
  const currentHeaders = new Headers(init.headers);
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetch(currentUrl, { method: currentMethod, headers: currentHeaders, body: currentBody, signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => undefined);
    if (!location || hop === 5) throw new Error(`HTTP redirect limit reached or missing Location (${res.status})`);
    const nextUrl = new URL(location, currentUrl);
    if (nextUrl.username || nextUrl.password) throw new Error("Redirect target contains credentials");
    if (mode === "same-origin" && nextUrl.origin !== initialUrl.origin) {
      throw new Error(`Blocked cross-origin redirect from ${initialUrl.origin} to ${nextUrl.origin}`);
    }
    if (mode === "https" && nextUrl.protocol !== "https:" && nextUrl.origin !== initialUrl.origin) {
      throw new Error("Cross-origin redirect requires https://");
    }
    if (nextUrl.origin !== currentUrl.origin) {
      currentHeaders.delete("authorization");
      currentHeaders.delete("cookie");
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
      currentMethod = "GET";
      currentBody = undefined;
      currentHeaders.delete("content-type");
    }
    currentUrl = nextUrl;
  }
  throw new Error("HTTP redirect loop");
}
