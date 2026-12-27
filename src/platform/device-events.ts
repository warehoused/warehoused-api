import { Injectable } from '@nestjs/common';
import type { DeviceEvent, DeviceEventType } from '@warehoused/contracts';
import type { Tx } from './db.js';

type Of<K extends DeviceEventType> = Extract<DeviceEvent, { type: K }>;
type Handler<K extends DeviceEventType> = (event: Of<K>, tx: Tx) => Promise<void>;

/** Each device event has exactly one owner, which accepts it or throws. */
@Injectable()
export class DeviceEvents {
  private readonly owners = new Map<DeviceEventType, Handler<never>>();
  handle<K extends DeviceEventType>(type: K, fn: Handler<K>) {
    if (this.owners.has(type)) throw new Error(`${type} already has an owner`);
    this.owners.set(type, fn as unknown as Handler<never>);
  }
  async dispatch(event: DeviceEvent, tx: Tx) {
    const owner = this.owners.get(event.type);
    if (!owner) throw new Error(`Nothing handles ${event.type}`);
    await owner(event as never, tx);
  }
}
