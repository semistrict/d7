export async function setStringAsync(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    document.execCommand("copy");
    document.body.removeChild(el);
    return true;
  } catch {
    return false;
  }
}

export async function getStringAsync(): Promise<string> {
  try {
    return (await navigator.clipboard?.readText()) ?? "";
  } catch {
    return "";
  }
}

export async function hasStringAsync(): Promise<boolean> {
  const value = await getStringAsync();
  return value.length > 0;
}

export async function getImageAsync(): Promise<null> {
  return null;
}

export async function hasImageAsync(): Promise<boolean> {
  return false;
}
