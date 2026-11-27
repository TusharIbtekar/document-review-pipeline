export async function multipartBody(
  fields: Record<string, string | { data: Buffer; filename: string }>,
): Promise<{ payload: Buffer; headers: Record<string, string> }> {
  const form = new FormData();
  for (const [name, v] of Object.entries(fields)) {
    if (typeof v === "string") form.append(name, v);
    else form.append(name, new Blob([new Uint8Array(v.data)]), v.filename);
  }
  const req = new Request("http://localhost", { method: "POST", body: form });
  return {
    payload: Buffer.from(await req.arrayBuffer()),
    headers: { "content-type": req.headers.get("content-type")! },
  };
}
