import PlayerStateStore from "../../services/playerstatestore";
import ConfigStore from "../../services/configstore";
import DiscordClient from "./minimal-discord-client";
import log from "electron-log";
import { DiscordActivity, DiscordActivityStatusDisplayType, DiscordActivityType } from "./minimal-discord-client/types";
import Integration from "../integration";
import MemoryStore from "../../services/memorystore";
import { DiscordListenButton, DiscordStatusDisplay, MemoryStoreSchema, StoreSchema } from "~shared/store/schema";
import { PlayerState, Thumbnail, VideoState } from "~shared/playerstatestore/types";

const DISCORD_CLIENT_ID = "1143202598460076053";

const DEFAULT_SETTINGS: StoreSchema["discordPresence"] = {
  statusDisplay: DiscordStatusDisplay.SongTitle,
  showWhenPaused: true,
  clearAfterPausedMinutes: 5,
  hideDuringAds: true,
  listenButton: DiscordListenButton.YouTubeMusic,
  artistButton: true
};

function getHighestResThumbnail(thumbnails: Thumbnail[] | undefined): string | null {
  if (!thumbnails || thumbnails.length === 0) return null;
  const best = thumbnails.reduce((acc, cur) => (cur.height * cur.width > acc.height * acc.width ? cur : acc));
  // Discord rejects asset URLs longer than 256 characters
  return best.url && best.url.length <= 256 ? best.url : null;
}

// Discord rejects strings shorter than 2 or longer than 128 characters
function stringLimit(str: string | null | undefined, limit = 128): string | undefined {
  const text = (str ?? "").trim();
  if (!text) return undefined;
  if (text.length > limit) return text.substring(0, limit - 3).trim() + "...";
  return text.length < 2 ? text.padEnd(2, "\u200b") : text;
}

export default class DiscordPresence extends Integration {
  public name = "DiscordPresence";
  public storeEnableProperty: Integration["storeEnableProperty"] = "integrations.discordPresenceEnabled";
  public override disableFlags = ["disable_discord_presence"];

  private discordClient: DiscordClient | null = null;
  private ready = false;
  private activityDebounceTimeout: NodeJS.Timeout | undefined = undefined;
  private pauseTimeout: NodeJS.Timeout | undefined = undefined;
  private connectionRetryTimeout: NodeJS.Timeout | undefined = undefined;
  private stateCallback: ((event: PlayerState) => void) | null = null;
  private unsubscribeSettings: (() => void) | null = null;

  private lastState: PlayerState | null = null;
  private lastActivityKey: string | null = null;
  private lastActivityEnd = 0;
  private clearedForIdle = false;

  private connectionRetries: number = 0;

  private get settings(): StoreSchema["discordPresence"] {
    const stored = this.getService(ConfigStore).get("discordPresence");
    return { ...DEFAULT_SETTINGS, ...stored };
  }

  private buildActivity(state: PlayerState | null): DiscordActivity | null {
    const settings = this.settings;
    const video = state?.videoDetails;
    if (!state || !video) return null;
    if (settings.hideDuringAds && state.adPlaying) return null;

    const playing = state.trackState === VideoState.Playing || state.trackState === VideoState.Buffering;
    if (!playing && !settings.showWhenPaused) return null;

    const { title, author, album, id, thumbnails, durationSeconds, channelId, albumId, isLive } = video;

    const activity: DiscordActivity = {
      type: DiscordActivityType.Listening,
      status_display_type: settings.statusDisplay as number as DiscordActivityStatusDisplayType,
      details: stringLimit(title),
      details_url: `https://music.youtube.com/watch?v=${id}`,
      state: stringLimit(author),
      state_url: channelId ? `https://music.youtube.com/channel/${channelId}` : undefined,
      assets: {
        large_image: getHighestResThumbnail(thumbnails) ?? "ytmd-logo",
        large_text: stringLimit(album),
        large_url: albumId ? `https://music.youtube.com/browse/${albumId}` : undefined,
        small_image: playing ? "play-border" : "pause-border",
        small_text: playing ? "Playing" : "Paused"
      },
      instance: false
    };

    if (playing) {
      const now = Date.now();
      const progress = Math.max(0, state.videoProgress);
      activity.timestamps = { start: Math.round(now - progress * 1000) };
      if (!isLive && durationSeconds > 0) {
        activity.timestamps.end = Math.round(now + Math.max(0, durationSeconds - progress) * 1000);
      }
    }

    const buttons: DiscordActivity["buttons"] = [];
    if (settings.listenButton === DiscordListenButton.YouTubeMusic) {
      buttons.push({ label: "Listen on YouTube Music", url: `https://music.youtube.com/watch?v=${id}` });
    } else if (settings.listenButton === DiscordListenButton.YTMDesktop) {
      buttons.push({ label: "Play on YTMDesktop", url: `ytmd://play/${id}` });
    }
    if (settings.artistButton && channelId) {
      buttons.push({ label: "View artist", url: `https://music.youtube.com/channel/${channelId}` });
    }
    if (buttons.length > 0) activity.buttons = buttons;

    return activity;
  }

  private sendActivity(activity: DiscordActivity | null) {
    if (!this.ready || !this.discordClient) return;
    if (activity) this.discordClient.setActivity(activity);
    else this.discordClient.clearActivity();
  }

  // YTMDesktop emits state roughly every second while playing. Only push to
  // Discord when something visible changed or the user seeked.
  private refresh(force = false) {
    const activity = this.buildActivity(this.lastState);
    const playing = Boolean(activity?.timestamps);
    const key = activity ? JSON.stringify({ ...activity, timestamps: undefined }) : "none";
    const end = activity?.timestamps?.end ?? activity?.timestamps?.start ?? 0;
    const seeked = playing && Math.abs(end - this.lastActivityEnd) > 2000;

    if (!force && key === this.lastActivityKey && !seeked) return;
    const keyChanged = key !== this.lastActivityKey;
    this.lastActivityKey = key;
    this.lastActivityEnd = end;

    if (keyChanged) {
      this.clearedForIdle = false;
      clearTimeout(this.pauseTimeout);
      this.pauseTimeout = undefined;
      const minutes = this.settings.clearAfterPausedMinutes;
      if (activity && !playing && minutes > 0) {
        this.pauseTimeout = setTimeout(() => {
          this.pauseTimeout = undefined;
          this.clearedForIdle = true;
          this.sendActivity(null);
        }, minutes * 60 * 1000);
      }
    }
    if (this.clearedForIdle) return;

    clearTimeout(this.activityDebounceTimeout);
    this.activityDebounceTimeout = setTimeout(() => {
      this.activityDebounceTimeout = undefined;
      this.sendActivity(activity);
    }, 500);
  }

  private playerStateChanged(state: PlayerState) {
    // Wait for full metadata so the first push already has album and thumbnails
    if (state.videoDetails && !state.hasFullMetadata) return;
    this.lastState = state;
    this.refresh();
  }

  private retryDiscordConnection() {
    if (!this.isEnabled) return;
    if (this.connectionRetries >= 30) {
      const memoryStore = this.getService(MemoryStore<MemoryStoreSchema>);
      memoryStore.set("discordPresenceConnectionFailed", true);
      return;
    }

    this.connectionRetries++;
    log.info(`Connecting to Discord attempt ${this.connectionRetries}/30`);

    clearTimeout(this.connectionRetryTimeout);
    this.connectionRetryTimeout = setTimeout(() => {
      if (!this.discordClient) return;
      this.discordClient.connect().catch(() => this.retryDiscordConnection());
    }, 5 * 1000);
  }

  public onSetup() {}

  public onEnabled(): void {
    if (this.discordClient) return;
    this.discordClient = new DiscordClient(DISCORD_CLIENT_ID);

    this.discordClient.on("connect", () => {
      this.connectionRetries = 0;
      const memoryStore = this.getService(MemoryStore<MemoryStoreSchema>);
      memoryStore.set("discordPresenceConnectionFailed", false);
    });
    this.discordClient.on("ready", () => {
      log.info("Discord presence ready");
      this.ready = true;
      this.refresh(true);
    });
    this.discordClient.on("close", () => {
      log.info("Discord connection closed");
      this.ready = false;
      this.retryDiscordConnection();
    });
    this.discordClient.connect().catch(() => this.retryDiscordConnection());

    this.stateCallback = event => this.playerStateChanged(event);
    const playerStateStore = this.getService(PlayerStateStore);
    playerStateStore.on("state-changed", this.stateCallback);
    this.lastState = playerStateStore.getState();

    this.unsubscribeSettings = this.getService(ConfigStore).onDidChange("discordPresence", () => {
      this.lastActivityKey = null;
      this.refresh(true);
    });
  }

  public onDisabled(): void {
    this.connectionRetries = 0;
    const memoryStore = this.getService(MemoryStore<MemoryStoreSchema>);
    memoryStore.set("discordPresenceConnectionFailed", false);

    clearTimeout(this.activityDebounceTimeout);
    clearTimeout(this.pauseTimeout);
    clearTimeout(this.connectionRetryTimeout);
    this.activityDebounceTimeout = this.pauseTimeout = this.connectionRetryTimeout = undefined;

    if (this.stateCallback) {
      this.getService(PlayerStateStore).off("state-changed", this.stateCallback);
      this.stateCallback = null;
    }
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    this.lastState = null;
    this.lastActivityKey = null;
    this.clearedForIdle = false;

    if (!this.discordClient) return;
    this.ready = false;
    this.discordClient.destroy();
    this.discordClient = null;
  }
}
