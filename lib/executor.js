import { ChannelType, PermissionFlagsBits } from "discord.js";

const CHANNEL_TYPE_MAP = {
  text: ChannelType.GuildText,
  voice: ChannelType.GuildVoice,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Dilempar executor bila pemilik setup meminta berhenti dari website
// (flag cancelRequested di status token). Caller (command) menangani ini
// sebagai status "failed" khusus, bukan error mentah.
export class AutosetupCancelledError extends Error {
  constructor(message = "Setup dihentikan oleh pengguna.") {
    super(message);
    this.name = "AutosetupCancelledError";
  }
}

function truncateDetail(text) {
  return String(text ?? "").slice(0, 500);
}

// hooks = { shouldStop?: async () => boolean, onStep?: (step) => void }
// Tanpa hooks, perilaku fungsi-fungsi di file ini persis seperti sebelumnya.
async function assertNotCancelled(hooks) {
  if (hooks?.shouldStop && (await hooks.shouldStop())) {
    throw new AutosetupCancelledError();
  }
}

// Pelaporan step tidak boleh menggagalkan eksekusi — error dari onStep
// (misalnya caller gagal POST ke website) ditelan di sini.
function emitStep(hooks, step) {
  try {
    hooks?.onStep?.(step);
  } catch {
    // abaikan — step bersifat informatif
  }
}

// Delay lebih panjang buat batch gede - channel create/delete termasuk endpoint
// yang paling ketat rate limit-nya di Discord, jadi makin banyak item makin butuh jaga jarak.
function delayFor(totalItems) {
  if (totalItems > 40) return 600;
  if (totalItems > 15) return 450;
  return 350;
}

function permissionsFromNames(names) {
  if (!Array.isArray(names)) return [];
  return names.map((n) => PermissionFlagsBits[n]).filter((v) => typeof v === "bigint");
}

function countTotalActions(config) {
  const roles = config.roles?.length || 0;
  const categories = config.categories?.length || 0;
  const channels = (config.categories || []).reduce((sum, c) => sum + (c.channels?.length || 0), 0);
  return roles + categories + channels;
}

// Hapus semua channel yang ada di server. Dipanggil cuma kalau user pilih wipe:true.
// Role tidak disentuh di sini — penghapusan role ada di wipeRoles() dengan
// daftar skip eksplisit (role bot tidak boleh ikut terhapus).
export async function wipeChannels(guild, onProgress, hooks) {
  let deleted = 0;
  const channels = [...guild.channels.cache.values()];
  const delay = delayFor(channels.length);

  emitStep(hooks, { key: "wipe-channels", label: "Menghapus channel lama", state: "running" });

  for (const channel of channels) {
    try {
      await assertNotCancelled(hooks);
      await channel.delete("Wipe sebelum /autosetup");
      deleted++;
      onProgress?.(deleted, channels.length, "wipe");
      await sleep(delay);
    } catch (err) {
      if (err instanceof AutosetupCancelledError) {
        emitStep(hooks, {
          key: "wipe-channels",
          label: "Menghapus channel lama",
          state: "skipped",
          detail: "dihentikan",
        });
        throw err;
      }
      // Channel anak dari category yang udah kehapus duluan biasanya udah ikut hilang, aman diskip
    }
  }

  emitStep(hooks, {
    key: "wipe-channels",
    label: "Menghapus channel lama",
    state: "done",
    detail: `${deleted} channel dihapus`,
  });

  return deleted;
}

// Hapus role lama di server, KECUALI role yang wajib dipertahankan:
// - @everyone (id-nya sama dengan guild.id, tidak bisa dihapus Discord)
// - role terkelola / managed (role bot ini sendiri, role integrasi/fitur lain)
// - role milik bot ini (role.tags.botId === client.user.id)
// - role dengan posisi >= posisi role tertinggi bot (bot memang tidak bisa
//   menghapus role di atas/di level hierarkinya, jadi di-skip eksplisit)
// onProgress(deleted, total, "wipe-roles") memakai total snapshot semua
// role dan delay dari jumlah itu — sama seperti pola wipeChannels. Role
// yang di-skip tidak menambah hitungan deleted.
export async function wipeRoles(guild, onProgress, hooks) {
  const highestPosition = guild.members?.me?.roles?.highest?.position;
  const botUserId = guild.client?.user?.id;

  function isSkippedRole(role) {
    if (role.id === guild.id) return true; // @everyone
    if (role.managed === true) return true;
    if (botUserId && role.tags?.botId === botUserId) return true;
    if (typeof highestPosition === "number" && role.position >= highestPosition) return true;
    return false;
  }

  const roles = [...guild.roles.cache.values()];
  const delay = delayFor(roles.length);
  let deleted = 0;

  emitStep(hooks, {
    key: "wipe-roles",
    label: "Menghapus role lama (kecuali role bot)",
    state: "running",
  });

  for (const role of roles) {
    if (isSkippedRole(role)) continue;
    try {
      await assertNotCancelled(hooks);
      await role.delete("Wipe oleh /autosetup");
      deleted++;
      onProgress?.(deleted, roles.length, "wipe-roles");
      await sleep(delay);
    } catch (err) {
      if (err instanceof AutosetupCancelledError) {
        emitStep(hooks, {
          key: "wipe-roles",
          label: "Menghapus role lama (kecuali role bot)",
          state: "skipped",
          detail: "dihentikan",
        });
        throw err;
      }
      // Role gagal dihapus (misalnya berubah hierarki di tengah jalan) — lanjut
    }
  }

  emitStep(hooks, {
    key: "wipe-roles",
    label: "Menghapus role lama (kecuali role bot)",
    state: "done",
    detail: `${deleted} role dihapus`,
  });

  return deleted;
}

// Bangun roles dulu, baru categories + channels di dalamnya.
// onProgress(doneCount, totalCount, label) dipanggil tiap 1 item berhasil dibuat.
function resolveOverwrites(guild, roleMap, overwrites) {
  if (!Array.isArray(overwrites)) return undefined;
  const resolved = [];
  for (const ow of overwrites) {
    const id = ow.role === "@everyone" ? guild.roles.everyone.id : roleMap.get(ow.role)?.id;
    if (!id) continue; // role gak ketemu (mungkin AI salah nyebut nama), skip aja daripada error
    resolved.push({
      id,
      allow: permissionsFromNames(ow.allow),
      deny: permissionsFromNames(ow.deny),
    });
  }
  return resolved.length ? resolved : undefined;
}

export async function buildGuild(guild, config, onProgress, hooks) {
  const summary = { roles: 0, categories: 0, channels: 0, errors: [], notes: [] };
  const total = countTotalActions(config);
  const delay = delayFor(total);
  let done = 0;
  const roleMap = new Map(); // nama role -> objek Role, dipakai buat resolve permissionOverwrites

  for (const roleDef of config.roles || []) {
    const roleKey = `role:${roleDef.name}`;
    const roleLabel = `Role: ${roleDef.name}`;
    emitStep(hooks, { key: roleKey, label: roleLabel, state: "running" });
    try {
      await assertNotCancelled(hooks);
      const role = await guild.roles.create({
        name: roleDef.name,
        color: roleDef.color || undefined,
        hoist: !!roleDef.hoist,
        mentionable: !!roleDef.mentionable,
        permissions: permissionsFromNames(roleDef.permissions),
        reason: "Dibuat oleh /autosetup",
      });
      roleMap.set(roleDef.name, role);
      summary.roles++;
      done++;
      onProgress?.(done, total, "role");
      emitStep(hooks, { key: roleKey, label: roleLabel, state: "done" });
      await sleep(delay);
    } catch (err) {
      if (err instanceof AutosetupCancelledError) {
        emitStep(hooks, { key: roleKey, label: roleLabel, state: "skipped", detail: "dihentikan" });
        throw err;
      }
      emitStep(hooks, {
        key: roleKey,
        label: roleLabel,
        state: "failed",
        detail: truncateDetail(err?.message || err),
      });
      summary.errors.push(`Role "${roleDef.name}": ${err.message}`);
    }
  }

  for (const catDef of config.categories || []) {
    const catKey = `cat:${catDef.name}`;
    const catLabel = `Kategori: ${catDef.name}`;
    emitStep(hooks, { key: catKey, label: catLabel, state: "running" });

    let category;
    try {
      await assertNotCancelled(hooks);
      const catPayload = {
        name: catDef.name,
        type: ChannelType.GuildCategory,
        reason: "Dibuat oleh /autosetup",
      };
      // Kategori sekarang juga bisa punya permissionOverwrites sendiri.
      // Channel di dalamnya tetap memakai overwrite masing-masing.
      const catOverwrites = resolveOverwrites(guild, roleMap, catDef.permissionOverwrites);
      if (catOverwrites !== undefined) {
        catPayload.permissionOverwrites = catOverwrites;
      }
      category = await guild.channels.create(catPayload);
      summary.categories++;
      done++;
      onProgress?.(done, total, "category");
      emitStep(hooks, { key: catKey, label: catLabel, state: "done" });
      await sleep(delay);
    } catch (err) {
      if (err instanceof AutosetupCancelledError) {
        emitStep(hooks, { key: catKey, label: catLabel, state: "skipped", detail: "dihentikan" });
        throw err;
      }
      emitStep(hooks, {
        key: catKey,
        label: catLabel,
        state: "failed",
        detail: truncateDetail(err?.message || err),
      });
      summary.errors.push(`Category "${catDef.name}": ${err.message}`);
      continue;
    }

    for (const chDef of catDef.channels || []) {
      const chanKey = `chan:${catDef.name}/${chDef.name}`;
      const chanLabel = `${catDef.name}/${chDef.name}`;
      emitStep(hooks, { key: chanKey, label: chanLabel, state: "running" });

      const type = CHANNEL_TYPE_MAP[chDef.type] ?? ChannelType.GuildText;
      const payload = {
        name: chDef.name,
        type,
        parent: category.id,
        reason: "Dibuat oleh /autosetup",
      };
      if (type !== ChannelType.GuildVoice && chDef.topic) {
        payload.topic = String(chDef.topic).slice(0, 1024);
      }
      if (type !== ChannelType.GuildVoice && chDef.nsfw) {
        payload.nsfw = true;
      }
      if (type === ChannelType.GuildText && Number(chDef.slowmode) > 0) {
        payload.rateLimitPerUser = Math.min(Number(chDef.slowmode), 21600);
      }
      const overwrites = resolveOverwrites(guild, roleMap, chDef.permissionOverwrites);
      if (overwrites) {
        payload.permissionOverwrites = overwrites;
      }

      try {
        await assertNotCancelled(hooks);
        await guild.channels.create(payload);
        summary.channels++;
        done++;
        onProgress?.(done, total, "channel");
        emitStep(hooks, { key: chanKey, label: chanLabel, state: "done" });
        await sleep(delay);
      } catch (err) {
        if (err instanceof AutosetupCancelledError) {
          emitStep(hooks, { key: chanKey, label: chanLabel, state: "skipped", detail: "dihentikan" });
          throw err;
        }
        // Tipe announcement/forum butuh server di-set jadi "Community" di Discord.
        // Kalau gagal gara-gara itu dan tipenya bukan text, fallback bikin sebagai text biasa.
        const looksLikeUnsupportedType =
          type !== ChannelType.GuildText && /BASE_TYPE_CHOICES|Invalid Form Body/i.test(err.message);

        if (looksLikeUnsupportedType) {
          try {
            await guild.channels.create({ ...payload, type: ChannelType.GuildText });
            summary.channels++;
            done++;
            summary.notes.push(
              `Channel "${chDef.name}" dibuat sebagai text biasa (tipe aslinya butuh Community Server aktif)`
            );
            onProgress?.(done, total, "channel");
            emitStep(hooks, { key: chanKey, label: chanLabel, state: "done" });
            await sleep(delay);
            continue;
          } catch (fallbackErr) {
            emitStep(hooks, {
              key: chanKey,
              label: chanLabel,
              state: "failed",
              detail: truncateDetail(fallbackErr?.message || fallbackErr),
            });
            done++;
            summary.errors.push(`Channel "${chDef.name}": ${fallbackErr.message}`);
            onProgress?.(done, total, "channel");
            continue;
          }
        }

        emitStep(hooks, {
          key: chanKey,
          label: chanLabel,
          state: "failed",
          detail: truncateDetail(err?.message || err),
        });
        done++;
        summary.errors.push(`Channel "${chDef.name}": ${err.message}`);
        onProgress?.(done, total, "channel");
      }
    }
  }

  return summary;
}
