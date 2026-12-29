function webBase() {
  const base = process.env.AUTOSETUP_WEB_URL?.replace(/\/$/, "");
  if (!base) {
    throw new Error("AUTOSETUP_WEB_URL belum diset di .env");
  }
  return base;
}

function botSecretHeaders(extra = {}) {
  return {
    "x-bot-secret": process.env.AUTOSETUP_BOT_SECRET || "",
    ...extra,
  };
}

export async function fetchConfigByToken(token) {
  const base = webBase();

  const res = await fetch(`${base}/api/setup/${encodeURIComponent(token)}`, {
    headers: botSecretHeaders(),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(data.error || `Gagal ambil config (status ${res.status})`);
  }

  return { config: data.config, options: data.options ?? {} };
}

// BEST-EFFORT: melaporkan status/steps setup ke website. Fungsi ini tidak
// boleh melempar error ke flow eksekusi — semua kegagalan hanya di-log dan
// menghasilkan return false.
export async function postSetupStatus(token, payload) {
  try {
    const base = webBase();
    const res = await fetch(`${base}/api/setup/${encodeURIComponent(token)}/status`, {
      method: "POST",
      headers: botSecretHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      console.error(`postSetupStatus gagal (status ${res.status}) untuk token ${token}`);
      return false;
    }

    return true;
  } catch (err) {
    console.error(`postSetupStatus gagal untuk token ${token}:`, err?.message || err);
    return false;
  }
}

// BEST-EFFORT: membaca status token di website (dipakai buat mengecek flag
// cancelRequested). Kegagalan apa pun menghasilkan null, tidak melempar.
export async function getSetupStatus(token) {
  try {
    const base = webBase();
    const res = await fetch(`${base}/api/setup/${encodeURIComponent(token)}/status`, {
      headers: botSecretHeaders(),
    });

    if (!res.ok) return null;

    return await res.json();
  } catch {
    return null;
  }
}
