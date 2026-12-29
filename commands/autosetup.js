import {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
} from "discord.js";
import { fetchConfigByToken, postSetupStatus, getSetupStatus } from "../lib/api.js";
import {
  AutosetupCancelledError,
  wipeChannels,
  wipeRoles,
  buildGuild,
} from "../lib/executor.js";

export const data = new SlashCommandBuilder()
  .setName("autosetup")
  .setDescription("Bangun struktur server (role/category/channel) dari blueprint AI pakai token")
  // Lapisan pertama di UI Discord: hanya member berpermission Administrator
  // yang bisa melihat/memakai command ini. Pemilik server selalu punya
  // permission Administrator secara implisit. Otorisasi sebenarnya tetap
  // dicek runtime di execute() di bawah (harus guild owner).
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addStringOption((opt) =>
    opt.setName("token").setDescription("Token dari website autosetup").setRequired(true)
  )
  .addBooleanOption((opt) =>
    opt
      .setName("wipe")
      .setDescription("Hapus semua channel yang ada sebelum bikin yang baru (DESTRUKTIF)")
      .setRequired(false)
  );

// Steps simulasi buat mode preview: semua item ditandai done + detail
// "pratinjau", tanpa menyentuh guild sama sekali. Key-nya sama persis dengan
// key yang dipakai buildGuild di mode apply supaya panel website konsisten.
function buildPreviewSteps(config) {
  const steps = [];

  for (const roleDef of config.roles || []) {
    steps.push({
      key: `role:${roleDef.name}`,
      label: `Role: ${roleDef.name}`,
      state: "done",
      detail: "pratinjau",
    });
  }

  for (const catDef of config.categories || []) {
    steps.push({
      key: `cat:${catDef.name}`,
      label: `Kategori: ${catDef.name}`,
      state: "done",
      detail: "pratinjau",
    });
    for (const chDef of catDef.channels || []) {
      steps.push({
        key: `chan:${catDef.name}/${chDef.name}`,
        label: `${catDef.name}/${chDef.name}`,
        state: "done",
        detail: "pratinjau",
      });
    }
  }

  return steps;
}

export async function execute(interaction) {
  // Bot ini public: siapa saja boleh invite bot ke servernya, tapi command
  // hanya boleh dijalankan sama pemilik server tempat command dijalankan
  // (orang yang membuat server itu), bukan owner bot dan bukan
  // admin/member lain. OWNER_IDS tidak lagi dipakai untuk gate di sini.
  if (!interaction.guild) {
    return interaction.reply({
      content: "Command ini hanya bisa dipakai di dalam server, bukan lewat DM.",
      ephemeral: true,
    });
  }

  if (interaction.user.id !== interaction.guild.ownerId) {
    return interaction.reply({
      content: "Command ini cuma bisa dipakai sama **pemilik server** ini.",
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const token = interaction.options.getString("token", true).trim();
  const wipe = interaction.options.getBoolean("wipe") ?? false;

  const me = interaction.guild.members.me;
  if (
    !me.permissions.has(PermissionFlagsBits.ManageChannels) ||
    !me.permissions.has(PermissionFlagsBits.ManageRoles)
  ) {
    return interaction.editReply(
      "Bot butuh permission **Manage Channels** dan **Manage Roles** di server ini dulu sebelum bisa jalanin autosetup."
    );
  }

  let config;
  let options;
  try {
    ({ config, options } = await fetchConfigByToken(token));
  } catch (err) {
    return interaction.editReply(`Gagal ambil blueprint: ${err.message}`);
  }

  // Normalisasi opsi eksekusi dari website. Token lama tanpa options
  // menghasilkan default: apply + DM owner + hapus role kecuali bot.
  const mode = options?.mode === "preview" ? "preview" : "apply";
  const notifyOwnerDm = options?.notifyOwnerDm !== false;
  const wipeRolesMode = options?.wipeRoles === "keep" ? "keep" : "exceptBot";

  const roleCount = config.roles?.length || 0;
  const categoryCount = config.categories?.length || 0;
  const channelCount = (config.categories || []).reduce(
    (sum, c) => sum + (c.channels?.length || 0),
    0
  );

  // DM progres ke owner server. Kegagalan DM (misalnya owner menutup DM)
  // tidak boleh menggagalkan setup apa pun.
  async function notifyOwner(text) {
    if (!notifyOwnerDm) return;
    try {
      const owner = await interaction.client.users
        .fetch(interaction.guild.ownerId)
        .catch(() => interaction.user);
      await owner.send(text);
    } catch (err) {
      console.error("Gagal kirim DM owner:", err?.message || err);
    }
  }

  // Status live ke website: Map steps by key (step yang sama diperbarui,
  // bukan diduplikasi), semua POST berjalan berurutan lewat satu queue
  // supaya snapshot lama tidak menyalip snapshot baru, dan status final
  // hanya diposting sekali.
  const stepsByKey = new Map();
  let finalStatusPosted = false;
  let statusQueue = Promise.resolve();

  function reportStatus(payload) {
    if (finalStatusPosted) return Promise.resolve(false);
    if (payload?.state === "done" || payload?.state === "failed") {
      finalStatusPosted = true;
    }
    const task = statusQueue.then(() => postSetupStatus(token, payload));
    statusQueue = task.catch(() => {});
    return task;
  }

  function recordStep(step) {
    if (!step?.key) return;
    stepsByKey.set(step.key, { ...step });
    void reportStatus({ state: "running", steps: [...stepsByKey.values()] });
  }

  // Cek stop dari website sebelum tiap item dieksekusi. Kegagalan GET
  // menghasilkan false (lanjut) — jangan pernah membatalkan setup hanya
  // karena endpoint status bermasalah.
  const shouldStop = async () => {
    const s = await getSetupStatus(token);
    return !!s?.cancelRequested;
  };

  const executorHooks = { shouldStop, onStep: recordStep };

  const embedLines = [
    `Bakal dibuat: **${roleCount}** role, **${categoryCount}** category, **${channelCount}** channel.`,
  ];
  if (mode === "preview") {
    embedLines.push(
      "👁️ **Mode PRATINJAU:** tidak ada yang dibuat/dihapus, bot hanya melapor."
    );
  } else {
    if (wipe) {
      embedLines.push(
        "⚠️ **wipe:true** — semua channel yang ada sekarang bakal **dihapus dulu** sebelum bikin yang baru. Ini gak bisa dibatalin."
      );
    }
    if (wipeRolesMode === "exceptBot") {
      embedLines.push(
        "⚠️ Semua role lama akan dihapus **KECUALI role bot** (@everyone, role terkelola/integrasi, dan role di atas hierarki bot tetap dipertahankan)."
      );
    }
  }
  if (notifyOwnerDm) {
    embedLines.push("📩 Owner server akan menerima DM progres.");
  }

  const embed = new EmbedBuilder()
    .setTitle("Konfirmasi Autosetup")
    .setColor(wipe ? 0xe0653f : 0x6fd3f5)
    .setDescription(embedLines.join("\n\n"));

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("autosetup_confirm").setLabel("Konfirmasi").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("autosetup_cancel").setLabel("Batal").setStyle(ButtonStyle.Secondary)
  );

  const message = await interaction.editReply({ embeds: [embed], components: [row] });

  let confirmation;
  try {
    confirmation = await message.awaitMessageComponent({
      filter: (i) => i.user.id === interaction.user.id,
      time: 30_000,
    });
  } catch {
    return interaction.editReply({ content: "Waktu konfirmasi habis, dibatalin.", embeds: [], components: [] });
  }

  if (confirmation.customId === "autosetup_cancel") {
    return confirmation.update({ content: "Dibatalin.", embeds: [], components: [] });
  }

  await confirmation.update({
    content:
      mode === "preview"
        ? "Mode pratinjau: bot hanya menyusun laporan, tidak ada yang dibuat/dihapus."
        : "Lagi ngebangun server... jangan tutup dulu, ini bisa makan waktu tergantung jumlah channel.",
    embeds: [],
    components: [],
  });

  // Update progress ke pesan ephemeral yang sama, tapi di-throttle biar gak spam Discord API
  // sendiri (min jeda 4 detik antar update, dan sekalian jaga-jaga token udah expired).
  let lastProgressUpdate = 0;
  function throttledProgress(text) {
    const now = Date.now();
    if (now - lastProgressUpdate < 4000) return;
    lastProgressUpdate = now;
    confirmation.editReply({ content: text, embeds: [], components: [] }).catch(() => {});
  }

  let resultLines;

  try {
    if (mode === "preview") {
      // PRATINJAU: tidak ada wipe/build sama sekali — hanya susun steps
      // simulasi dari config, laporkan sebagai done, dan DM hasilnya.
      await notifyOwner(
        "👁️ Pratinjau autosetup dimulai — tidak ada yang dibuat/dihapus, bot hanya melapor."
      );

      for (const step of buildPreviewSteps(config)) {
        stepsByKey.set(step.key, step);
      }

      await reportStatus({
        state: "done",
        summary: {
          roles: roleCount,
          categories: categoryCount,
          channels: channelCount,
          wiped: 0,
          rolesWiped: 0,
        },
        steps: [...stepsByKey.values()],
      });

      await notifyOwner(
        `👁️ Pratinjau autosetup selesai.\nRencana: **${roleCount}** role, **${categoryCount}** category, **${channelCount}** channel.\nTidak ada yang dibuat atau dihapus.`
      );

      resultLines = [
        "👁️ **Mode PRATINJAU selesai** — tidak ada yang dibuat/dihapus, bot hanya melapor.",
        `Rencana role: **${roleCount}**`,
        `Rencana category: **${categoryCount}**`,
        `Rencana channel: **${channelCount}**`,
        `Channel lama dihapus: **0**`,
        `Role lama dihapus: **0**`,
      ];
    } else {
      // APPLY: lapor running, DM mulai, wipe channel (kalau dipilih di
      // slash command), wipe role kecuali bot (default opsi token),
      // lalu bangun struktur baru.
      await reportStatus({ state: "running", steps: [...stepsByKey.values()] });

      await notifyOwner(
        `🚀 Setup autosetup dimulai.\nRencana: **${roleCount}** role, **${categoryCount}** category, **${channelCount}** channel.` +
          (wipeRolesMode === "exceptBot"
            ? "\nRole lama akan dihapus kecuali role bot."
            : "\nRole lama dipertahankan.")
      );

      let wipedCount = 0;
      if (wipe) {
        wipedCount = await wipeChannels(
          interaction.guild,
          (done, total) => {
            throttledProgress(`🗑️ Menghapus channel lama... ${done}/${total}`);
          },
          executorHooks
        );
      }

      let rolesWiped = 0;
      if (wipeRolesMode === "exceptBot") {
        rolesWiped = await wipeRoles(
          interaction.guild,
          (done, total) => {
            throttledProgress(`🗑️ Menghapus role lama... ${done}/${total}`);
          },
          executorHooks
        );
      }

      const summary = await buildGuild(
        interaction.guild,
        config,
        (done, total, label) => {
          throttledProgress(`⚙️ Membangun server... ${done}/${total} (${label})`);
        },
        executorHooks
      );

      resultLines = [
        wipe ? `Channel lama dihapus: **${wipedCount}**` : null,
        `Role dibuat: **${summary.roles}**`,
        `Category dibuat: **${summary.categories}**`,
        `Channel dibuat: **${summary.channels}**`,
        wipeRolesMode === "exceptBot" ? `Role lama dihapus: **${rolesWiped}**` : null,
      ].filter(Boolean);

      if (summary.notes?.length) {
        resultLines.push(
          "",
          `ℹ️ ${summary.notes.length} catatan:`,
          ...summary.notes.slice(0, 10).map((n) => `- ${n}`)
        );
      }

      if (summary.errors.length) {
        resultLines.push(
          "",
          `⚠️ ${summary.errors.length} error:`,
          ...summary.errors.slice(0, 10).map((e) => `- ${e}`)
        );
      }

      // Error di dalam buildGuild tetap ditampilkan di Discord (resultLines
      // di atas), tapi status website tetap "done".
      await reportStatus({
        state: "done",
        summary: {
          roles: summary.roles,
          categories: summary.categories,
          channels: summary.channels,
          wiped: wipedCount,
          rolesWiped,
        },
        steps: [...stepsByKey.values()],
      });

      await notifyOwner(
        `✅ Setup autosetup selesai.\nRole dibuat: **${summary.roles}**\nCategory dibuat: **${summary.categories}**\nChannel dibuat: **${summary.channels}**\nChannel lama dihapus: **${wipedCount}**` +
          (wipeRolesMode === "exceptBot" ? `\nRole lama dihapus: **${rolesWiped}**` : "")
      );
    }
  } catch (err) {
    if (err instanceof AutosetupCancelledError) {
      for (const [key, step] of stepsByKey) {
        if (step.state === "running") {
          stepsByKey.set(key, { ...step, state: "skipped", detail: "dihentikan" });
        }
      }

      await reportStatus({
        state: "failed",
        error: "Setup dihentikan oleh pengguna.",
        steps: [...stepsByKey.values()],
      });
      await notifyOwner("🛑 Setup autosetup dihentikan oleh pengguna dari website.");
      await confirmation
        .editReply({
          content: "🛑 Setup dihentikan oleh pengguna dari website.",
          embeds: [],
          components: [],
        })
        .catch(() => {});
      return;
    }

    const errorMessage = String(err?.message || err).slice(0, 500);
    await reportStatus({
      state: "failed",
      error: errorMessage,
      steps: [...stepsByKey.values()],
    });
    await notifyOwner(`⚠️ Setup autosetup gagal: ${errorMessage}`);
    await confirmation
      .editReply({ content: `⚠️ Setup gagal: ${errorMessage}`, embeds: [], components: [] })
      .catch(() => {});
    return;
  }

  // PENTING: pakai `confirmation`, bukan `interaction`, buat edit hasil akhir.
  // Kalau prosesnya lama (banyak channel/role) dan token interaksi (hidup 15 menit)
  // keburu expired, fallback kirim hasil sebagai pesan biasa di channel biar gak hilang.
  const resultContent = resultLines.join("\n");
  try {
    await confirmation.editReply({ content: resultContent, embeds: [], components: [] });
  } catch (err) {
    console.error("Gagal edit reply (kemungkinan token expired), fallback ke channel message:", err.message);
    await interaction.channel
      ?.send({ content: `${interaction.user}, hasil autosetup:\n${resultContent}` })
      .catch(() => {});
  }
}
