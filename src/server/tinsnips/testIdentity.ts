import { tinsnipsOwnerGrant, tinsnipsTestGrant } from '../reconciliation/jiraWork'
import { TINSNIPS_OWNER_PATH, type TestIdentity } from './config'

export const testActor = (test: TestIdentity) => `tinsnips-test:${test.name}`

/** Who a change is written as. The test identity never gets the owner's name or grant. */
export function writeAs(test: TestIdentity | undefined, login: string) {
  return test
    ? { actor: testActor(test), who: 'Test identity', options: { testGrant: { grant: tinsnipsTestGrant, cards: test.cards } } } as const
    : { actor: `${TINSNIPS_OWNER_PATH}:${login}`, who: 'Owner', options: { ownerGrant: tinsnipsOwnerGrant } } as const
}
