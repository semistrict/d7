/** Calls the hosted embeddings API. */
export async function embed(text: string): Promise<readonly number[]> {
  const response = await fetch(process.env.EMBEDDINGS_URL!, { method: "POST", body: text });
  return (await response.json()) as readonly number[];
}
