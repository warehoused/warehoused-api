import { randomBytes, randomUUID } from 'node:crypto';
import type { Role } from '@warehoused/contracts';
import type { Tx } from '../../platform/db.js';
import { IdentityService } from './identity.service.js';
import { users } from './schema.js';

const DEMO_USERS: { email: string; name: string; role: Role; sites: string[] | null }[] = [
  { email: 'admin@warehoused.example', name: 'Ines Varga', role: 'admin', sites: null },
  { email: 'manager@warehoused.example', name: 'Theo Marsh', role: 'manager', sites: null },
  { email: 'operator@warehoused.example', name: 'Kavya Rao', role: 'operator', sites: ['WH-01', 'WH-02'] },
  { email: 'viewer@warehoused.example', name: 'Jonas Lind', role: 'viewer', sites: null },
];

export interface DemoCredentials { users: { email: string; password: string; role: string }[]; deviceKey: string }

/** Creates the demo accounts with random passwords. */
export async function seedIdentity(tx: Tx, identity: IdentityService): Promise<DemoCredentials> {
  const out: DemoCredentials['users'] = [];
  for (const u of DEMO_USERS) {
    const password = randomBytes(9).toString('base64url');
    await tx.insert(users).values({ id: randomUUID(), ...u, passwordHash: await IdentityService.hashPassword(password) });
    out.push({ email: u.email, password, role: u.role });
  }
  const { key } = await identity.createDeviceKey(tx, 'Yard simulator', null);
  return { users: out, deviceKey: key };
}
