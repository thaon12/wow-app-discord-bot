/**
 * outbox-notifier.js
 *
 * When an Officer or GM reacts with 📤 (:outbox_tray:) on a message in the
 * guild bank channel, DM the message's author to let them know their request
 * has been handled.
 *
 * /bank_channel: lets a GM pick which channel that is. The choice is saved per
 * server in outbox-config.json (next to this file, gitignored) so it survives
 * restarts. Until one is set, DEFAULT_CHANNEL_ID is used.
 *
 * Requires the Message Content intent (both in code and toggled on in the
 * Discord Developer Portal under Bot > Privileged Gateway Intents) — without
 * it, message.content comes back empty for messages the bot didn't author.
 */

const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');

const DEFAULT_CHANNEL_ID = '1474176992399065322';
const OUTBOX_EMOJI = '📤';
const CONFIG_FILE = path.join(__dirname, 'outbox-config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read outbox-config.json:', err);
    return {};
  }
}

function saveConfig(config) {
  // Write to a temp file first, then rename, so a crash mid-write can't leave
  // a half-written config behind.
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

/** Returns the channel ID the notifier watches in a server. */
function getOutboxChannelId(guildId) {
  return loadConfig()[guildId]?.channelId ?? DEFAULT_CHANNEL_ID;
}

function hasAccess(member) {
  const isGM = process.env.GM_ROLE_ID && member.roles.cache.has(process.env.GM_ROLE_ID);
  const isOfficer = process.env.OFFICER_ROLE_ID && member.roles.cache.has(process.env.OFFICER_ROLE_ID);
  return isGM || isOfficer;
}

// Guards against DMing the author twice — e.g. two officers react, or one
// removes and re-adds the reaction. Cleared on restart; worst case then is
// one extra DM, which is harmless.
const notified = new Set();

async function handleReactionAdd(reaction, user) {
  try {
    if (user.bot) return;
    if (reaction.emoji.name !== OUTBOX_EMOJI) return;
    if (reaction.message.channelId !== getOutboxChannelId(reaction.message.guildId)) return;

    if (reaction.partial) await reaction.fetch();
    const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;

    if (notified.has(message.id)) return;

    const member = await message.guild.members.fetch(user.id).catch(() => null);
    if (!member || !hasAccess(member)) return;

    const author = message.author;
    if (!author || author.bot) return;

    notified.add(message.id);

    const quote = message.content
      ? message.content.split('\n').map((line) => `> ${line}`).join('\n')
      : '> *(no text content)*';
    const link = `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`;

    const dmText = `Your request has been completed. Allow for 1 hour for the request to arrive to your mailbox.\n\n${quote}\n\n${link}`;

    try {
      await author.send(dmText);
    } catch (err) {
      console.error(`outbox notifier: failed to DM ${author.id}:`, err.message);
      // Let the officer know the DM didn't go through, and allow a retry.
      await message.react('⚠️').catch(() => {});
      notified.delete(message.id);
    }

    // Always send a copy to the officer/GM who reacted, independent of
    // whether the author's DM above succeeded.
    try {
      await user.send(`Copy — sent to ${author.tag} (<@${author.id}>):\n\n${dmText}`);
    } catch (err) {
      console.error(`outbox notifier: failed to send copy to ${user.id}:`, err.message);
    }
  } catch (err) {
    console.error('outbox notifier:', err.message);
  }
}

function attachOutboxNotifier(client) {
  client.on('messageReactionAdd', (reaction, user) => handleReactionAdd(reaction, user));
}

const bankChannelCommand = new SlashCommandBuilder()
  .setName('bank_channel')
  .setDescription('Set which channel the 📤 guild bank reaction works in')
  .addSubcommand((sub) =>
    sub
      .setName('set')
      .setDescription('Pick the guild bank request channel')
      .addChannelOption((opt) =>
        opt
          .setName('channel')
          .setDescription('The guild bank request channel')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub.setName('show').setDescription('Show the current guild bank request channel')
  );

async function handleBankChannelCommand(interaction) {
  const isGM = process.env.GM_ROLE_ID && interaction.member?.roles.cache.has(process.env.GM_ROLE_ID);
  if (!isGM) {
    await interaction.reply({ content: '❌ Only GMs can run this command.', flags: MessageFlags.Ephemeral });
    return;
  }

  const guildId = interaction.guildId;
  const sub = interaction.options.getSubcommand();

  if (sub === 'set') {
    const channel = interaction.options.getChannel('channel', true);
    const config = loadConfig();
    config[guildId] = { ...config[guildId], channelId: channel.id };
    saveConfig(config);

    let content = `✅ The ${OUTBOX_EMOJI} reaction now works in <#${channel.id}>.`;
    const canRead = channel
      .permissionsFor(interaction.guild.members.me)
      ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
    if (!canRead) {
      content += '\n⚠️ I can\'t read that channel yet. Give me View Channel and Read Message History there, or it won\'t work.';
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    return;
  }

  if (sub === 'show') {
    const id = getOutboxChannelId(guildId);
    const content = interaction.guild.channels.cache.has(id)
      ? `The ${OUTBOX_EMOJI} reaction works in <#${id}>.`
      : 'The guild bank channel can\'t be found. Run `/bank_channel set` to pick one.';
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

module.exports = { attachOutboxNotifier, bankChannelCommand, handleBankChannelCommand };
