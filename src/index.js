require('dotenv').config();

const {
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits,
  WebhookClient,
} = require('discord.js');
const { createBlacklistStore } = require('./blacklist-store');
const { canManageBlacklist, canRunDeepSearch, parseAdminIds } = require('./authorization');
const { enforceBlacklist } = require('./blacklist-enforcement');
const { sendBlacklistNotice } = require('./blacklist-notifications');
const { resolveGuildName } = require('./source-guild-name');
const { createPagesPublisher } = require('./pages-publisher');
const { lookupRobloxUser } = require('./roblox-lookup');
const { normalizeHttpUrl } = require('./url-validation');
const { MAX_IMAGE_BYTES, parseReport, sendReport } = require('./report-webhook');
const { createReportServer } = require('./report-server');

const { DISCORD_TOKEN } = process.env;
const blacklistAdminIds = parseAdminIds(process.env.BLACKLIST_ADMIN_IDS);
const blacklistSourceGuildId = process.env.BLACKLIST_SOURCE_GUILD_ID || process.env.DISCORD_GUILD_ID;
const blacklistAdminRoleId = process.env.BLACKLIST_ADMIN_ROLE_ID || '1564786163401752617';
const auditWebhook = process.env.BLACKLIST_AUDIT_WEBHOOK_URL
  ? new WebhookClient({ url: process.env.BLACKLIST_AUDIT_WEBHOOK_URL })
  : null;
const reportWebhook = process.env.REPORT_WEBHOOK_URL
  ? new WebhookClient({ url: process.env.REPORT_WEBHOOK_URL })
  : null;
const appealWebhook = process.env.APPEAL_WEBHOOK_URL
  ? new WebhookClient({ url: process.env.APPEAL_WEBHOOK_URL })
  : null;

if (!DISCORD_TOKEN) {
  console.error('Set DISCORD_TOKEN in your .env file.');
  process.exit(1);
}
if (!blacklistSourceGuildId) {
  console.error('Set BLACKLIST_SOURCE_GUILD_ID in your .env file.');
  process.exit(1);
}

const store = createBlacklistStore();
const pagesPublisher = createPagesPublisher();
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const reportServer = createReportServer({
  webhook: reportWebhook,
  appealWebhook,
  allowedOrigin: process.env.REPORT_WEBSITE_ORIGIN || 'https://blacklist-bot.github.io',
});

function reasonForBan(reason, actorId, sourceGuildId) {
  const detail = reason ? `: ${reason}` : '';
  const source = sourceGuildId ? ` (source server ${sourceGuildId})` : '';
  return `Blacklist added by ${actorId}${detail}${source}`.slice(0, 512);
}

async function getBlacklistSourceName() {
  return resolveGuildName(client, blacklistSourceGuildId);
}

async function syncPublicBlacklist() {
  store.ensureBlacklistIds();
  const entries = store.list(blacklistSourceGuildId);
  for (const entry of entries) {
    if (entry.username) continue;

    try {
      const user = await client.users.fetch(entry.user_id);
      const username = user.username?.slice(0, 100) ?? '';
      if (username) store.updateUsername(blacklistSourceGuildId, entry.user_id, username);
    } catch (error) {
      console.warn(`Could not resolve username for blacklist user ${entry.user_id}:`, error.message);
    }
  }

  const sourceName = await getBlacklistSourceName();
  const latestActions = store.latestHistoryActions(blacklistSourceGuildId);
  return pagesPublisher.publish(
    store.list(blacklistSourceGuildId),
    sourceName,
    latestActions.filter((event) => event.action === 'removed').map((event) => event.user_id),
    latestActions.filter((event) => event.action === 'added').map((event) => event.user_id),
  );
}

async function sendBlacklistAudit(action, interaction, userId, reason, unbanned, entry = {}) {
  if (!auditWebhook) return;

  const embed = new EmbedBuilder()
    .setColor(action === 'added' ? 0xc0392b : 0x2980b9)
    .setTitle(`Blacklist entry ${action}`)
    .addFields(
      { name: 'User', value: `<@${userId}> (${userId})` },
      { name: 'Moderator', value: `<@${interaction.user.id}> (${interaction.user.id})` },
      { name: 'Source server', value: `${interaction.guild.name} (${interaction.guildId})` },
      { name: 'Reason', value: (reason || 'No reason provided').slice(0, 1024) },
    )
    .setTimestamp();

  if (entry.blacklist_id) {
    embed.addFields({ name: 'Blacklist ID', value: entry.blacklist_id });
  }
  if (entry.roblox_username) {
    embed.addFields({ name: 'Roblox username', value: entry.roblox_username.slice(0, 1024) });
  }
  if (entry.proof_url) {
    embed.addFields({ name: 'Evidence link', value: entry.proof_url.slice(0, 1024) });
  }
  if (entry.proof_image_url) {
    embed.addFields({ name: 'Evidence image', value: entry.proof_image_url.slice(0, 1024) });
  }
  if (typeof unbanned === 'boolean') {
    embed.addFields({ name: 'User unbanned', value: unbanned ? 'Yes' : 'No' });
  }

  try {
    await auditWebhook.send({ embeds: [embed] });
  } catch (error) {
    console.error('Could not send blacklist audit webhook:', error.message);
  }
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Ready as ${readyClient.user.tag}`);
  if (blacklistAdminIds.size === 0) {
    console.warn('BLACKLIST_ADMIN_IDS is empty; /blacklist management commands are disabled.');
  }
  if (!auditWebhook) {
    console.warn('BLACKLIST_AUDIT_WEBHOOK_URL is empty; blacklist audit embeds are disabled.');
  }
  const reportPort = Number(process.env.REPORT_API_PORT || 3000);
  reportServer.listen(reportPort, '0.0.0.0', () => {
    console.log(`Public report endpoint listening on port ${reportPort}`);
  });
  if (!reportWebhook) console.warn('REPORT_WEBHOOK_URL is empty; report submissions will return 503.');
  if (!appealWebhook) console.warn('APPEAL_WEBHOOK_URL is empty; appeal submissions will return 503.');
  void syncPublicBlacklist();
});

client.on(Events.GuildMemberAdd, async (member) => {
  const entry = store.get(member.guild.id, member.id);
  if (!entry) return;

  try {
    await member.ban({ reason: reasonForBan(entry.reason, entry.created_by) });
    console.log(`Banned blacklisted user ${member.id} in server ${member.guild.id}`);
  } catch (error) {
    console.error(`Could not enforce blacklist in server ${member.guild.id}:`, error.message);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (!interaction.inGuild()) {
    await interaction.reply({ content: 'This command can only be used in a server.', ephemeral: true });
    return;
  }

  if (
    interaction.commandName === 'blacklist' &&
    ['add', 'remove', 'edit'].includes(interaction.options.getSubcommand()) &&
    interaction.guildId !== blacklistSourceGuildId
  ) {
    const sourceName = await getBlacklistSourceName();
    await interaction.reply({
      content: `Blacklist entries can only be managed in **${sourceName}**.`,
      ephemeral: true,
    });
    return;
  }
  if (
    interaction.commandName === 'blacklist' &&
    ['add', 'remove', 'edit'].includes(interaction.options.getSubcommand())
  ) {
    const memberRoles = interaction.member?.roles;
    const roleIds = Array.isArray(memberRoles)
      ? memberRoles
      : [...(memberRoles?.cache?.keys() ?? [])];
    const hasBanPermission = interaction.memberPermissions?.has(PermissionFlagsBits.BanMembers) ?? false;
    if (!canManageBlacklist({
      userId: interaction.user.id,
      guildId: interaction.guildId,
      sourceGuildId: blacklistSourceGuildId,
      roleIds,
      adminRoleId: blacklistAdminRoleId,
      hasBanPermission,
      adminIds: blacklistAdminIds,
    })) {
      await interaction.reply({
        content: `You need the Ban Members permission or the source server's blacklist manager role to manage entries.`,
        ephemeral: true,
      });
      return;
    }
  }
  if (interaction.commandName === 'deep-search') {
    const hasBanPermission = interaction.memberPermissions?.has(PermissionFlagsBits.BanMembers) ?? false;
    if (!canRunDeepSearch(hasBanPermission)) {
      await interaction.reply({
        content: 'You need the Ban Members permission in this server to use deep search.',
        ephemeral: true,
      });
      return;
    }
  }

  try {
    if (interaction.commandName === 'roblox-search') {
      await interaction.deferReply({ ephemeral: true });
      try {
        const account = await lookupRobloxUser(interaction.options.getString('username'));
        if (!account) {
          await interaction.editReply('No Roblox account was found with that username.');
          return;
        }

        const embed = new EmbedBuilder()
          .setColor(account.isBanned ? 0xc0392b : 0x2e8b57)
          .setTitle(account.displayName || account.username)
          .setURL(`https://www.roblox.com/users/${account.id}/profile`)
          .setDescription(account.description || 'This account has no public description.')
          .addFields(
            { name: 'Username', value: account.username, inline: true },
            { name: 'User ID', value: account.id, inline: true },
            { name: 'Roblox ban status', value: account.isBanned ? 'Banned' : 'Not banned', inline: true },
            { name: 'Verified badge', value: account.hasVerifiedBadge ? 'Yes' : 'No', inline: true },
            { name: 'Friends', value: account.friends === null ? 'Unavailable' : String(account.friends), inline: true },
            { name: 'Followers', value: account.followers === null ? 'Unavailable' : String(account.followers), inline: true },
            { name: 'Created', value: account.createdAt || 'Unavailable', inline: false },
          );
        await interaction.editReply({ embeds: [embed] });
      } catch (error) {
        console.error('Roblox account lookup failed:', error.message);
        await interaction.editReply(error.message || 'Roblox account lookup is temporarily unavailable.');
      }
      return;
    }

    if (interaction.commandName === 'report-user') {
      if (!reportWebhook) {
        await interaction.reply({ content: 'User reporting is not configured right now.', ephemeral: true });
        return;
      }

      await interaction.deferReply({ ephemeral: true });
      try {
        const proofUrl = interaction.options.getString('proof_url')?.trim() ?? '';
        const attachment = interaction.options.getAttachment('proof_image');
        let proofImage;
        if (attachment) {
          if (attachment.size > MAX_IMAGE_BYTES) throw new Error('Proof images must be smaller than 4 MB.');
          const imageResponse = await fetch(attachment.url);
          if (!imageResponse.ok) throw new Error('Could not read the uploaded proof image.');
          const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
          if (imageBuffer.length > MAX_IMAGE_BYTES) throw new Error('Proof images must be smaller than 4 MB.');
          proofImage = {
            contentType: attachment.contentType,
            dataBase64: imageBuffer.toString('base64'),
          };
        }

        const report = parseReport({
          userId: interaction.options.getString('user_id'),
          reason: interaction.options.getString('reason'),
          proofUrl,
          proofImage,
          reporterId: `${interaction.user.tag} (${interaction.user.id})`,
          source: 'Discord',
        });
        await sendReport(reportWebhook, report);
        await interaction.editReply('Report sent to admins for review. It does not automatically blacklist or ban the user.');
      } catch (error) {
        await interaction.editReply(error.message || 'Could not submit the report.');
      }
      return;
    }

    if (interaction.commandName === 'check-user') {
      const userId = interaction.options.getString('user_id');
      if (!/^\d{17,20}$/.test(userId)) {
        await interaction.reply({ content: 'Enter a valid Discord user ID.', ephemeral: true });
        return;
      }

      const currentEntry = store.get(blacklistSourceGuildId, userId);
      const history = store.history(blacklistSourceGuildId, userId, 5);
      if (!currentEntry && history.length === 0) {
        await interaction.reply({ content: 'This user has no current or recorded previous blacklist entries.', ephemeral: true });
        return;
      }

      let username = currentEntry?.username || history.find((event) => event.username)?.username || '';
      if (!username) {
        try {
          username = (await client.users.fetch(userId)).username?.slice(0, 100) ?? '';
        } catch {
          username = 'Username unavailable';
        }
      }

      const embed = new EmbedBuilder()
        .setColor(currentEntry ? 0xdf7968 : 0x91a778)
        .setTitle('User blacklist history')
        .setDescription(`**${username}** (${userId})`)
        .addFields({ name: 'Current status', value: currentEntry ? 'Currently blacklisted' : 'Not currently blacklisted' });
      if (currentEntry?.reason) {
        embed.addFields({ name: 'Current reason', value: currentEntry.reason.slice(0, 1024) });
      }
      if (currentEntry?.proof_url) {
        embed.addFields({ name: 'Current proof link', value: currentEntry.proof_url.slice(0, 1024) });
      }
      if (currentEntry?.proof_image_url) {
        embed.addFields({ name: 'Current proof image', value: currentEntry.proof_image_url.slice(0, 1024) });
      }
      for (const [index, event] of history.entries()) {
        const detail = [
          event.reason ? `Reason: ${event.reason}` : '',
          event.action_reason ? `Action note: ${event.action_reason}` : '',
          event.proof_url ? `Proof link: ${event.proof_url}` : '',
          event.proof_image_url ? `Proof image: ${event.proof_image_url}` : '',
        ].filter(Boolean).join('\n').slice(0, 1024) || 'No reason or proof was recorded.';
        embed.addFields({
          name: `${event.action === 'added' ? 'Added' : 'Removed'} · ${event.created_at} · ${index + 1}`.slice(0, 256),
          value: detail,
        });
      }
      await interaction.reply({ embeds: [embed], ephemeral: true });
      return;
    }

    if (interaction.commandName === 'blacklist') {
      const subcommand = interaction.options.getSubcommand();
      if (subcommand === 'list') {
        const sourceName = await getBlacklistSourceName();
        const entries = store.list(blacklistSourceGuildId);
        if (entries.length === 0) {
          await interaction.reply({ content: `There are no blacklist entries from **${sourceName}**.`, ephemeral: true });
          return;
        }

        const pageSize = 10;
        const page = interaction.options.getInteger('page') ?? 1;
        const pageCount = Math.ceil(entries.length / pageSize);
        if (page > pageCount) {
          await interaction.reply({ content: `There are only ${pageCount} page(s).`, ephemeral: true });
          return;
        }

        const pageEntries = entries.slice((page - 1) * pageSize, page * pageSize);
        const lines = pageEntries.map((entry) => {
          const reason = entry.reason ? `: ${entry.reason.slice(0, 120)}` : '';
          return `• **${entry.blacklist_id}** <@${entry.user_id}> (${entry.user_id})${reason}`;
        });
        await interaction.reply({
          content: `**${sourceName} server blacklist (${page}/${pageCount})**\n${lines.join('\n')}`,
          ephemeral: true,
        });
        return;
      }

      const userId = interaction.options.getString('user_id');
      if (subcommand !== 'edit' && !/^\d{17,20}$/.test(userId)) {
        await interaction.reply({ content: 'Enter a valid Discord user ID.', ephemeral: true });
        return;
      }

      if (subcommand === 'add') {
        const reason = interaction.options.getString('reason')?.trim() ?? '';
        const robloxUsername = interaction.options.getString('roblox_username')?.trim() ?? '';
        const proofUrlInput = interaction.options.getString('proof_url')?.trim() ?? '';
        const proofUrl = normalizeHttpUrl(proofUrlInput);
        const proofImage = interaction.options.getAttachment('proof_image');
        if (proofUrlInput && !proofUrl) {
          await interaction.reply({ content: 'Proof links must use a valid http:// or https:// URL.', ephemeral: true });
          return;
        }
        if (store.get(blacklistSourceGuildId, userId)) {
          await interaction.reply({ content: `<@${userId}> is already on this server's blacklist.`, ephemeral: true });
          return;
        }

        await interaction.deferReply({ ephemeral: true });
        let username = '';
        try {
          username = (await client.users.fetch(userId)).username?.slice(0, 100) ?? '';
        } catch (error) {
          console.warn(`Could not resolve username for blacklist user ${userId}:`, error.message);
        }
        store.add(
          blacklistSourceGuildId,
          userId,
          reason,
          interaction.user.id,
          proofUrl,
          proofImage?.url ?? '',
          proofImage?.contentType ?? '',
          username,
          robloxUsername,
        );
        const addedEntry = store.get(blacklistSourceGuildId, userId);
        await sendBlacklistNotice(client, userId, interaction.guild, reason);
        try {
          await interaction.guild.members.ban(userId, { reason: reasonForBan(reason, interaction.user.id) });
        } catch (error) {
          store.remove(blacklistSourceGuildId, userId);
          throw error;
        }

        store.recordHistory(blacklistSourceGuildId, userId, 'added', interaction.user.id, store.get(blacklistSourceGuildId, userId));
        const published = await syncPublicBlacklist();
        await sendBlacklistAudit(
          'added',
          interaction,
          userId,
          reason,
          undefined,
          store.get(blacklistSourceGuildId, userId),
        );
        await interaction.editReply(
          `Blacklisted and banned <@${userId}> from this server.` +
          (published ? '' : ' The public website could not be updated; an admin should check the Pages token and bot logs.'),
        );
        return;
      }

      if (subcommand === 'remove') {
        const reason = interaction.options.getString('reason')?.trim() ?? '';
        const existingEntry = store.get(blacklistSourceGuildId, userId);
        if (!existingEntry) {
          await interaction.reply({ content: `<@${userId}> is not on this server's blacklist.`, ephemeral: true });
          return;
        }
        store.recordHistory(blacklistSourceGuildId, userId, 'removed', interaction.user.id, existingEntry, reason);
        store.remove(blacklistSourceGuildId, userId);
        const published = await syncPublicBlacklist();

        let unbanned = false;
        try {
          await interaction.guild.members.unban(userId, `Blacklist removed by ${interaction.user.id}`);
          unbanned = true;
        } catch (error) {
          if (error.code !== 10026) throw error;
        }

        await sendBlacklistAudit('removed', interaction, userId, reason, unbanned, existingEntry);
        const status = unbanned ? ' and unbanned them' : '';
        await interaction.reply({
          content: `Removed <@${userId}> from this server's blacklist${status}.` +
            (published ? '' : ' The public website could not be updated; an admin should check the Pages token and bot logs.'),
          ephemeral: true,
        });
        return;
      }

      if (subcommand === 'edit') {
        const blacklistId = interaction.options.getString('blacklist_id')?.trim() ?? '';
        if (!/^RB-[A-F0-9]{12}$/.test(blacklistId)) {
          await interaction.reply({ content: 'Enter a valid blacklist ID (for example, RB-0123456789AB).', ephemeral: true });
          return;
        }
        const currentEntry = store.getByBlacklistId(blacklistSourceGuildId, blacklistId);
        if (!currentEntry) {
          await interaction.reply({ content: `No blacklist entry found with ID ${blacklistId}.`, ephemeral: true });
          return;
        }

        const nextUserId = interaction.options.getString('user_id')?.trim() || currentEntry.user_id;
        if (!/^\d{17,20}$/.test(nextUserId)) {
          await interaction.reply({ content: 'Enter a valid Discord user ID.', ephemeral: true });
          return;
        }
        const reasonInput = interaction.options.getString('reason');
        const robloxInput = interaction.options.getString('roblox_username');
        const proofUrlInput = interaction.options.getString('proof_url');
        const proofImage = interaction.options.getAttachment('proof_image');
        const clearProof = interaction.options.getBoolean('clear_proof') ?? false;
        if (clearProof && (proofUrlInput || proofImage)) {
          await interaction.reply({ content: 'Use clear_proof or provide new proof, not both.', ephemeral: true });
          return;
        }
        if (store.get(blacklistSourceGuildId, nextUserId) && nextUserId !== currentEntry.user_id) {
          await interaction.reply({ content: `<@${nextUserId}> already has a blacklist entry.`, ephemeral: true });
          return;
        }

        const proofUrl = clearProof
          ? ''
          : proofUrlInput === null
            ? currentEntry.proof_url
            : normalizeHttpUrl(proofUrlInput.trim());
        if (proofUrlInput && !proofUrl) {
          await interaction.reply({ content: 'Proof links must use a valid http:// or https:// URL.', ephemeral: true });
          return;
        }

        await interaction.deferReply({ ephemeral: true });
        let username = currentEntry.username;
        if (nextUserId !== currentEntry.user_id) {
          try {
            username = (await client.users.fetch(nextUserId)).username?.slice(0, 100) ?? '';
          } catch {
            username = '';
          }
          try {
            await interaction.guild.members.ban(nextUserId, {
              reason: reasonForBan(reasonInput ?? currentEntry.reason, interaction.user.id),
            });
          } catch (error) {
            await interaction.editReply(`Could not ban the replacement user ID: ${error.message}`);
            return;
          }
        }

        const proofImageUrl = clearProof ? '' : proofImage?.url ?? currentEntry.proof_image_url;
        const proofImageType = clearProof ? '' : proofImage?.contentType ?? currentEntry.proof_image_type;

        const updatedEntry = {
          ...currentEntry,
          user_id: nextUserId,
          username,
          roblox_username: robloxInput === null ? currentEntry.roblox_username : robloxInput.trim(),
          reason: reasonInput === null ? currentEntry.reason : reasonInput.trim(),
          proof_url: proofUrl,
          proof_image_url: proofImageUrl,
          proof_image_type: proofImageType,
        };
        if (!store.updateEntry(blacklistSourceGuildId, blacklistId, updatedEntry)) {
          if (nextUserId !== currentEntry.user_id) {
            await interaction.guild.members.unban(nextUserId, 'Blacklist edit could not be saved').catch(() => {});
          }
          await interaction.editReply('Could not update that blacklist entry.');
          return;
        }

        if (nextUserId !== currentEntry.user_id) {
          store.recordHistory(blacklistSourceGuildId, currentEntry.user_id, 'removed', interaction.user.id, currentEntry, `Edited as ${blacklistId}`);
          store.recordHistory(blacklistSourceGuildId, nextUserId, 'added', interaction.user.id, updatedEntry, `Edited from ${currentEntry.user_id}`);
          await interaction.guild.members.unban(currentEntry.user_id, `Blacklist entry ${blacklistId} edited`).catch(() => {});
        } else {
          store.recordHistory(blacklistSourceGuildId, nextUserId, 'added', interaction.user.id, updatedEntry, `Edited blacklist ${blacklistId}`);
        }

        const published = await syncPublicBlacklist();
        await sendBlacklistAudit('edited', interaction, nextUserId, updatedEntry.reason, undefined, updatedEntry);
        await interaction.editReply(
          `Updated blacklist entry **${blacklistId}** for <@${nextUserId}>.` +
          (published ? '' : ' The public website could not be updated; an admin should check the Pages token and bot logs.'),
        );
        return;
      }

    }

    if (interaction.commandName === 'deep-search') {
      const entries = store.list(blacklistSourceGuildId);
      const sourceName = await getBlacklistSourceName();
      await interaction.deferReply({ ephemeral: true });
      const result = await enforceBlacklist(
        interaction.guild,
        entries,
        (entry) => reasonForBan(entry.reason, entry.created_by, entry.guild_id),
        store,
        blacklistSourceGuildId,
      );
      const failureNote = result.failedCount > 0
        ? ` Could not process ${result.failedCount} user(s); check the bot's role and permissions.`
        : '';
      await interaction.editReply(
        `Deep search checked ${result.checkedCount} blacklist entry/entries from **${sourceName}**, banned ${result.bannedCount}, unbanned ${result.unbannedCount} removed user(s), and skipped ${result.alreadyBannedCount} already-banned user(s).${failureNote}`,
      );
    }
  } catch (error) {
    console.error(`Command ${interaction.commandName} failed:`, error.message);
    const response = {
      content: 'The command failed. Check that the bot has Ban Members permission and that its role is above the target user.',
      ephemeral: true,
    };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(response).catch(() => {});
    } else {
      await interaction.reply(response).catch(() => {});
    }
  }
});

client.login(DISCORD_TOKEN).catch((error) => {
  console.error('Could not log in to Discord:', error.message);
  process.exitCode = 1;
});