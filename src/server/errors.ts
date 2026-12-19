/*
 * errors.ts — the typed failures of an MQTT session, as Effect tagged errors.
 *
 * Each one is an Error whose message is the log line the simulator has always written for it, so the
 * UI log (and the tests that read it) see the same text; code can match on `_tag` instead of on text.
 */
import * as Data from 'effect/Data';

/* publish / subscribe: no PUBACK / SUBACK within opTimeoutMs */
export class AckTimeout extends Data.TaggedError('AckTimeout')<{ readonly op: string; readonly ms: number }> {
  override get message(): string { return `${this.op}: no ack within ${this.ms} ms`; }
}

/* the socket closed while the operation waited for its ack */
export class SocketClosed extends Data.TaggedError('SocketClosed')<{ readonly op: string }> {
  override get message(): string { return `${this.op}: connection closed before the ack`; }
}

/* mqtt.js rejected the publish (its own error message is kept) */
export class PublishFailed extends Data.TaggedError('PublishFailed')<{ readonly op: string; readonly reason: string }> {
  override get message(): string { return this.reason; }
}

/* the broker refused a SUBSCRIBE (0x80 for a topic: mqtt.js rejects the whole request) */
export class SubackRefused extends Data.TaggedError('SubackRefused')<{ readonly topics: readonly string[]; readonly reason: string; readonly acl: string }> {
  override get message(): string { return `broker refused the subscription to ${this.topics.join(', ')} (${this.reason}): ${this.acl}`; }
}

/* the SUBACK granted less than the QoS asked for */
export class SubackDowngraded extends Data.TaggedError('SubackDowngraded')<{ readonly qos: number; readonly granted: string; readonly acl: string }> {
  override get message(): string { return `broker granted less than QoS ${this.qos} for ${this.granted}: ${this.acl}`; }
}

/* the bdSeq store cannot be read, is corrupt, or cannot be written: no CONNECT (no bdSeq may be reused) */
export class BdSeqUnavailable extends Data.TaggedError('BdSeqUnavailable')<{ readonly reason: string }> {
  override get message(): string { return this.reason; }
}

/* a Sparkplug message of the session queue did not go out: the session is failed */
export class NotPublished extends Data.TaggedError('NotPublished')<{ readonly type: string; readonly where: string }> {
  override get message(): string { return `${this.type} ${this.where} was not published`; }
}

export type AckError = AckTimeout | SocketClosed;
export type PublishError = AckError | PublishFailed;
export type SubscribeError = AckError | SubackRefused | SubackDowngraded;
