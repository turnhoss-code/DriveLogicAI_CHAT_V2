import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import { handleFirestoreError, OperationType } from './firestore';
import { Trip, TripEvent } from '../types';

export type ChatChannel = 'live' | 'chatbot';

export interface PersistentChatMessage {
  id: string;
  sender: 'user' | 'ai';
  text: string;
  timestamp: number;
  channel?: ChatChannel;
}

const CHAT_COLLECTION = 'chat_messages';
const MAX_CHAT_HISTORY = 60;
const MAX_TEXT_LENGTH = 4000;
const ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const getStorageKey = (channel: ChatChannel) =>
  channel === 'chatbot' ? 'ztcd_ai_chatbot_history' : 'ztcd_persistent_chat_history';

function sanitizeDocId(rawId?: string): string {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (cleaned && ID_REGEX.test(cleaned)) {
    return cleaned.slice(0, 128);
  }
  return `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

function canSyncUserWithFirestore(userId?: string | null): userId is string {
  return Boolean(
    userId &&
    ID_REGEX.test(userId) &&
    auth.currentUser &&
    auth.currentUser.uid === userId
  );
}

/**
 * Synchronous 0ms local cache read so UI never waits for network round-trips.
 */
export function getCachedChatHistory(channel: ChatChannel = 'live'): PersistentChatMessage[] {
  try {
    const raw = localStorage.getItem(getStorageKey(channel));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((m) => m && typeof m.text === 'string' && (m.sender === 'user' || m.sender === 'ai' || m.role === 'user' || m.role === 'ai'))
          .map((m, idx) => ({
            id: sanitizeDocId(m.id || `cached_${m.timestamp || idx}`),
            sender: (m.sender || m.role) === 'user' ? 'user' : 'ai',
            text: String(m.text),
            timestamp: typeof m.timestamp === 'number' ? m.timestamp : Date.now() - (parsed.length - idx),
            channel,
          }));
      }
    }
  } catch {
    // ignore malformed local cache
  }
  return [];
}

function writeLocalCache(messages: PersistentChatMessage[], channel: ChatChannel): void {
  try {
    localStorage.setItem(getStorageKey(channel), JSON.stringify(messages.slice(-MAX_CHAT_HISTORY)));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Asynchronously pulls chat history from Firestore (cache-first with non-blocking cloud hydration).
 */
export async function loadChatHistory(
  userId?: string | null,
  channel: ChatChannel = 'live'
): Promise<PersistentChatMessage[]> {
  const cached = getCachedChatHistory(channel);
  if (!canSyncUserWithFirestore(userId)) {
    return cached;
  }

  try {
    const q = query(collection(db, CHAT_COLLECTION), where('userId', '==', userId));
    const snap = await getDocs(q);
    const remote: PersistentChatMessage[] = [];
    snap.forEach((docSnap) => {
      const d = docSnap.data();
      if (d && d.channel === channel && typeof d.text === 'string') {
        remote.push({
          id: docSnap.id,
          sender: d.sender === 'user' ? 'user' : 'ai',
          text: d.text,
          timestamp: typeof d.timestamp === 'number' ? d.timestamp : Date.now(),
          channel,
        });
      }
    });

    if (remote.length > 0) {
      remote.sort((a, b) => a.timestamp - b.timestamp);
      const bounded = remote.slice(-MAX_CHAT_HISTORY);
      writeLocalCache(bounded, channel);
      return bounded;
    }
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.LIST, CHAT_COLLECTION);
    } catch {
      // Fall back gracefully to local cache if offline or permissions are pending
    }
  }

  return cached;
}

/**
 * Real-time asynchronous Firestore subscription (onSnapshot) for instant cross-session chat pulls.
 * Immediately emits local cached messages at 0ms while streaming Firestore updates in the background.
 */
export function subscribeToChatHistory(
  userId: string | null | undefined,
  channel: ChatChannel,
  onUpdate: (messages: PersistentChatMessage[]) => void
): () => void {
  const cached = getCachedChatHistory(channel);
  if (cached.length > 0) {
    onUpdate(cached);
  }

  if (!canSyncUserWithFirestore(userId)) {
    return () => {};
  }

  const q = query(collection(db, CHAT_COLLECTION), where('userId', '==', userId));
  return onSnapshot(
    q,
    (snapshot) => {
      const remote: PersistentChatMessage[] = [];
      snapshot.forEach((docSnap) => {
        const d = docSnap.data();
        if (d && d.channel === channel && typeof d.text === 'string') {
          remote.push({
            id: docSnap.id,
            sender: d.sender === 'user' ? 'user' : 'ai',
            text: d.text,
            timestamp: typeof d.timestamp === 'number' ? d.timestamp : Date.now(),
            channel,
          });
        }
      });
      if (remote.length > 0) {
        remote.sort((a, b) => a.timestamp - b.timestamp);
        const bounded = remote.slice(-MAX_CHAT_HISTORY);
        writeLocalCache(bounded, channel);
        onUpdate(bounded);
      }
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, CHAT_COLLECTION);
      } catch {
        // Structured error logged; keep live chat responsive on cached data
      }
    }
  );
}

/**
 * Optimistically saves a message to local cache at 0ms and asynchronously writes to Firestore
 * in the background without blocking live chat responses or audio playback.
 */
export async function savePersistentMessage(
  msg: { sender: 'user' | 'ai'; text: string; id?: string; timestamp?: number },
  userId?: string | null,
  channel: ChatChannel = 'live'
): Promise<PersistentChatMessage[]> {
  const trimmedText = String(msg.text || '').trim().slice(0, MAX_TEXT_LENGTH);
  if (!trimmedText) {
    return getCachedChatHistory(channel);
  }

  const now = typeof msg.timestamp === 'number' && msg.timestamp > 0 ? msg.timestamp : Date.now();
  const newMsg: PersistentChatMessage = {
    id: sanitizeDocId(msg.id || `msg_${now}_${Math.random().toString(36).substring(2, 8)}`),
    sender: msg.sender,
    text: trimmedText,
    timestamp: now,
    channel,
  };

  const history = getCachedChatHistory(channel);
  const last = history[history.length - 1];
  if (
    last &&
    last.sender === newMsg.sender &&
    last.text === newMsg.text &&
    Math.abs(last.timestamp - newMsg.timestamp) < 3000
  ) {
    return history;
  }

  const updated = [...history, newMsg].slice(-MAX_CHAT_HISTORY);
  writeLocalCache(updated, channel);

  // Fire-and-forget asynchronous Firestore write (O(1) document write, never blocks caller)
  if (canSyncUserWithFirestore(userId)) {
    const docPath = `${CHAT_COLLECTION}/${newMsg.id}`;
    void setDoc(doc(db, CHAT_COLLECTION, newMsg.id), {
      userId,
      channel,
      sender: newMsg.sender,
      text: newMsg.text,
      timestamp: newMsg.timestamp,
      createdAt: newMsg.timestamp,
    }).catch((error) => {
      try {
        handleFirestoreError(error, OperationType.CREATE, docPath);
      } catch {
        // Logged via structured FirestoreErrorInfo without interrupting live chat
      }
    });
  }

  return updated;
}

/**
 * Immediately clears local chat cache and asynchronously deletes the user's channel messages in Firestore.
 */
export async function clearPersistentHistory(
  userId?: string | null,
  channel: ChatChannel = 'live'
): Promise<void> {
  try {
    localStorage.removeItem(getStorageKey(channel));
  } catch {
    // ignore
  }

  if (!canSyncUserWithFirestore(userId)) {
    return;
  }

  // Run Firestore cleanup asynchronously without blocking UI reset
  void (async () => {
    try {
      const q = query(collection(db, CHAT_COLLECTION), where('userId', '==', userId));
      const snap = await getDocs(q);
      const targets = snap.docs.filter((d) => d.data()?.channel === channel);
      if (targets.length === 0) return;

      const batch = writeBatch(db);
      targets.slice(0, 450).forEach((docSnap) => batch.delete(docSnap.ref));
      await batch.commit();

      if (targets.length > 450) {
        await Promise.all(targets.slice(450).map((docSnap) => deleteDoc(docSnap.ref)));
      }
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.DELETE, CHAT_COLLECTION);
      } catch {
        // Logged via structured FirestoreErrorInfo
      }
    }
  })();
}

/**
 * Formats prior chats into a clear summary for Gemini Live system instruction
 */
export function formatPriorChatsSummary(chats: PersistentChatMessage[], maxTurns = 12): string {
  if (!chats || chats.length === 0) {
    return "No prior chats recorded yet. This is your initial session with the driver.";
  }
  const recent = chats.slice(-maxTurns);
  return recent.map(c => {
    const role = c.sender === 'user' ? 'Driver' : 'DriveLogic AI';
    const time = new Date(c.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `[${time}] ${role}: ${c.text}`;
  }).join('\n');
}

/**
 * Formats prior trips into a detailed summary for Gemini Live
 */
export function formatPriorTripsSummary(trips: Trip[], maxTrips = 5): string {
  if (!trips || trips.length === 0) {
    return "No prior trips logged yet.";
  }

  const recent = trips.slice(0, maxTrips);
  return recent.map((t, idx) => {
    const dateStr = new Date(t.startTime).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const durationMin = t.endTime ? Math.round((t.endTime - t.startTime) / 60000) : 15;
    const eventCounts = {
      braking: t.events.filter(e => e.type === 'harsh_braking').length,
      accel: t.events.filter(e => e.type === 'rapid_acceleration').length,
      cornering: t.events.filter(e => e.type === 'sharp_cornering').length,
      overheat: t.events.filter(e => e.type === 'overheating').length,
    };
    return `Trip #${idx + 1} (${dateStr}): ${t.distance.toFixed(1)} miles, ${durationMin} min duration, avg damage score ${Math.round(t.averageDamageScore || 0)}/100. Harsh events: ${eventCounts.braking} harsh brakings, ${eventCounts.accel} rapid accelerations, ${eventCounts.cornering} sharp corners.`;
  }).join('\n');
}

/**
 * Formats harsh events history across all trips for Gemini Live
 */
export function formatHarshEventsSummary(trips: Trip[]): string {
  const allEvents: { event: TripEvent; tripDate: string }[] = [];
  trips.forEach(t => {
    const tripDate = new Date(t.startTime).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    (t.events || []).forEach(e => allEvents.push({ event: e, tripDate }));
  });

  if (allEvents.length === 0) {
    return "No harsh driving events logged.";
  }

  allEvents.sort((a, b) => b.event.timestamp - a.event.timestamp);

  const top10 = allEvents.slice(0, 10);
  return top10.map(({ event, tripDate }) => {
    const typeLabel = event.type.replace('_', ' ').toUpperCase();
    const locStr = event.location ? `at (${event.location.lat.toFixed(4)}, ${event.location.lng.toFixed(4)})` : '';
    return `- [${tripDate}] ${typeLabel}: Severity ${Math.round(event.severity)}/100 ${locStr}`;
  }).join('\n');
}
