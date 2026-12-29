/**
 * The digest each credential path minted before any channel policy input existed, one per Profile member and
 * per call site of `permissionsFor`. `was` is the label the digest was first printed under; `key` is the
 * standing label, with no source line in it.
 */
type L7Recorded = { readonly key: string; readonly was: string; readonly digest: string };

export const L7_RECORDED: readonly L7Recorded[] = [
  { key: "profile agent", was: "profile agent", digest: "3a3d824a16acda25232c0d12250ff6486fea7529df05584c7a4169906d4bc38e" },
  { key: "profile observer", was: "profile observer", digest: "7d66081aea98ea567864d3628423c28148d6c9849d145c6d6c0d7d82e20a5626" },
  { key: "profile admin", was: "profile admin", digest: "d2deaed7f9fb27f2cb83d9c98d2209489f02c3578b1837fe7c35a64d26bffbe7" },
  { key: "profile supervisor", was: "profile supervisor", digest: "6c320f1c8e1c683eb9144cac9867e84310e79c9c9d8cfeb4fc4a4aa999c423ad" },
  { key: "profile manager-caller", was: "profile manager-caller", digest: "9e86065455e5d0fa73729d34d0fc7cb869e12cb5c347df9c6fd5bf96bae014dc" },
  { key: "profile remote-manager", was: "profile remote-manager", digest: "db14199c6f062abf0f2864b3f387f98a44f054a3dfd367c56c5e079b3671f1a6" },
  { key: "profile environment-bootstrap", was: "profile environment-bootstrap", digest: "a8735c9ba77a7886220ac1c0398aac01bbb0b71690c3009f42c09c068342e39d" },
  { key: "profile environment-manager-supervisor", was: "profile environment-manager-supervisor", digest: "1e17985755bda278bec873516dd59284a46d2d402be17375f3b8f61bf7fde0b1" },
  { key: "profile environment-manager-executor", was: "profile environment-manager-executor", digest: "a3afbc00aa6763a2e6a641f6265ac46f5230e930dd902d412293304967b9e560" },
  { key: "profile environment-manager-goal-writer", was: "profile environment-manager-goal-writer", digest: "9462ab90ec7c1d8c8fa87c195b0fde0d2b97846519656fb91f84ebb6406ec21b" },
  { key: "profile provisioner", was: "profile provisioner", digest: "a4debde3a8647f4efc52cde69eb4cdabda409144ac12759b27a0b155e907711e" },
  { key: "profile deprovisioner", was: "profile deprovisioner", digest: "2a3ee0c407f7063cf99e85d413daac2e22943c9a6ef22a976edbccc8c19bc5b3" },
  { key: "profile boundary-pauser", was: "profile boundary-pauser", digest: "294fe6e263cc9a4f45204831f7462638f6ac3ba70d9881717099f0e2376dfd0d" },
  { key: "profile retirement-requester", was: "profile retirement-requester", digest: "3ecd23438626d9e37910a7b98b2d1dc9160d904cc7654f8cb38d3746d48f3c2a" },
  { key: "profile presence-keeper", was: "profile presence-keeper", digest: "e01a0b27890b8a25bbe866339eb24e65f58daac84161baf1ade1a7dc334d29f2" },
  { key: "profile lifecycle-executor", was: "profile lifecycle-executor", digest: "0e893a3eba66fc87ecb04f2050621948b12ae0ba8e12a7f58474a495dee28144" },
  { key: "profile endpoint-serve-executor", was: "profile endpoint-serve-executor", digest: "c23f7543bfbc939bda94fe4ca46a15d4e68356eb692eec527b8ddd0ab4f3a589" },
  { key: "profile operator", was: "profile operator", digest: "3ed4dc4da307654f60ead0b996add4b9df045c04f90da0ffd0d3f7a6fb642538" },
  { key: "profile purger", was: "profile purger", digest: "6b476c61a3ffec7bfbf3d1874662feedb42e9491317fde65ee013ee3681b501a" },
  { key: "profile backup", was: "profile backup", digest: "c87e40418631f91d7586247400d9241042b32d7685686545da3c2c3e829cfe1d" },
  { key: "profile restore", was: "profile restore", digest: "bc44b55542eb13db3d1ddb2abaec0476c0032b2efa0b939bd9e5dd8ab3e43f4b" },
  { key: "profile delivery", was: "profile delivery", digest: "03ff36b6bada3bd08f090e8b520b1937c40ec4d74c935707c09013f6b4680c83" },
  { key: "profile membership-rw", was: "profile membership-rw", digest: "7b72debc2744f07cdb54d0893277153730ff0932e110981660772d4841ed16a5" },
  { key: "profile space-quiescence-reader", was: "profile space-quiescence-reader", digest: "f1d88bc6e1bccf46a517ea41f380faf9270e29ec2c38a28d8949218ccad969bb" },
  { key: "profile probe", was: "profile probe", digest: "99317524d34d01a9f3d686a07669d27dae6bfa7baf385fc63ff5d5ddb6867490" },
  { key: "profile channel-writer", was: "profile channel-writer", digest: "fb07db51e4899aef8b63a64eda1925adc82cc88e9bd816496a6b717593acb3a7" },
  { key: "profile channel-purger", was: "profile channel-purger", digest: "1fb9e185a3a80d06f236e6b584062860f2334a4763c3da2659cafe52b704c668" },
  { key: "profile static-label-purger", was: "profile static-label-purger", digest: "8ce76ff424b20a178a71ca6664c07dffb9c7b757f7859993ab6c5b926bcef1c8" },
  { key: "profile display-label-history-reader", was: "profile display-label-history-reader", digest: "6d3ac9660742fbab83967980c32342970799ea92318a05ae95711bc11c14ad1d" },
  { key: "profile teardown", was: "profile teardown", digest: "622f3af5af4645ada6dd6eba2385666b998a6d19dc71125c4928fc9a601c14c7" },
  { key: "profile membership-store-recreate", was: "profile membership-store-recreate", digest: "e5940ff3b27a64e5c551473678eaeeb80493112361d23a142ff40cc041d706d6" },
  { key: "profile issued-store-recreate", was: "profile issued-store-recreate", digest: "fbd672b4e464eeafcf319288457c2b1edb5d7a2f229f2a70bf6da9b2ba6519f7" },
  { key: "profile control-caller-privileged", was: "profile control-caller-privileged", digest: "ed36f3d1a2e5ccb55a79af9b3491ccbd5f5b0bb7a1cba7db81a4ad636604ae79" },
  { key: "profile control-caller-admin", was: "profile control-caller-admin", digest: "bfacfc716636a63bdd3e395af5be469c89a18a38b07ee71ff7f9c99c591441aa" },
  { key: "profile deployer", was: "profile deployer", digest: "3567b95fe32f88712ee19e9d4ac7682d68900a9571f7438923b0ab5f36eec9db" },
  { key: "profile agent-caller", was: "profile agent-caller", digest: "bc00c087ddc9c10f698993f31b5f89e2df84f476a2446aa5e13b53c853a0cbfc" },
  { key: "profile file-sharer", was: "profile file-sharer", digest: "bd3316b31e99b626ed6d45b170648f6d4d18fc33e3063201e0f038ec1c85e8a7" },
  { key: "profile session-transfer", was: "profile session-transfer", digest: "9bf4996f83b2f7fa980323979cf454b3cc6648e127f5e723afd3d895eaa75250" },
  { key: "profile endpoint-serve", was: "profile endpoint-serve", digest: "b135b92cbcfc5f54a00a5b157a63d0bd9e8d53e6a043cff08354d5f3ae3d08b8" },
  { key: "profile goal-writer", was: "profile goal-writer", digest: "08c95e0774fbfefdc5c947f5c4a044d39b7e304e6def04d630a4bba04798b8b8" },
  { key: "profile session-caller", was: "profile session-caller", digest: "686e5c68071524fd209a19248a70cdc9e15fd34b051152a1a4cc547269030f09" },
  { key: "profile dm-reader", was: "profile dm-reader", digest: "02ce4d712dce4999cc04356bd4017e2aa67d9ad488ab8f65b8df7124c31e85ff" },
  { key: "profile session-ledger", was: "profile session-ledger", digest: "acfcbea55b5b810bd09a09ff7da2227f5baabd16224a03a14a6c966a5ef95cbf" },
  { key: "profile session-serving", was: "profile session-serving", digest: "dae1949f90dc34d2510df4a7ddfcb86995f6eade105cd3cb0eb692d3bc420857" },
  { key: "profile run-driver", was: "profile run-driver", digest: "25fac0667bed685d26dbec7c46364c81bf56e429785f0361830d3208e8e2b738" },
  { key: "profile run-mediator", was: "profile run-mediator", digest: "a6d3e6f51a15bbcc3ae01e42265a3b630d944d25e6d49e5e3ab5cb8a55e6b3bf" },
  { key: "profile run-operator", was: "profile run-operator", digest: "86994e64518cf4d3ecf6dfc8774f5dbe9b820bf28b633530c20f79df53d9e0ec" },
  { key: "profile endpoint-evictor", was: "profile endpoint-evictor", digest: "8058055f4dd2e31eec1f2d504513e1fe93ead65186acb2ba53dbc7540f9c802a" },
  { key: "profile issuer", was: "profile issuer", digest: "d4856dfe9edc1f0bdc57a2bb32372e4b90abc2adcd15929a4cb6eb263ef0358f" },
  { key: "profile registry-reader", was: "profile registry-reader", digest: "27666e6e598f2328535f4b542e675ce402f38b921aed36b682815266bf072bf3" },
  { key: "profile run-admitter", was: "profile run-admitter", digest: "3d13d54028d59d1aa6aedc920e22e860c9a683fcf6ee2ac5cc23beda79880df3" },
  { key: "profile run-channel-reader", was: "profile run-channel-reader", digest: "21d7d0bdaa5489569797dca191cc16c7f42757565c0efc4ac361845835c7e10a" },
  { key: "profile transfer-writer", was: "profile transfer-writer", digest: "de0e08ba38479e9ce091e7ffcb1cc2bf4a5d6580fd458afbb667849aa10e3f3f" },
  { key: "profile transfer-reader", was: "profile transfer-reader", digest: "93ad1c5e73c11d10ca8f0f8fb6880a70d34428495a232af8a254ea5d0e7b671e" },
  { key: "profile artifact-data", was: "profile artifact-data", digest: "1c9036b69bf998bace3185fc60a9851d62be8279363efca176df2c30a951943f" },
  { key: "profile artifact-sweeper", was: "profile artifact-sweeper", digest: "d47519bdd830a661d169f60042877782e633427da5af3328260f6a2c6ec6d464" },
  { key: "site permissions.ts session-caller", was: "site permissions.ts:188 session-caller", digest: "6c2a9740685ee192eef0bb594e875ac70518fd20b855aa92f6f52f7fb284a989" },
  { key: "site permissions.ts transfer-writer", was: "site permissions.ts:194 transfer-writer", digest: "619bb8fbac6e5ae96dda97ba4d8954a8245f2a52ff2a55903eef351b0816e7f8" },
  { key: "site permissions.ts channel-purger", was: "site permissions.ts:196 channel-purger", digest: "dd5941291dfc0b19d86072b347032fcc8d6f014113f99e9793fcc393388d4794" },
  { key: "site permissions.ts dm-reader", was: "site permissions.ts:201 dm-reader", digest: "1fd0f9368f7b43b3534e26467cd8803fa9aabba50e7b9b81b1143fd476cb221e" },
  { key: "site permissions.ts manager-caller", was: "site permissions.ts:206 manager-caller", digest: "d713d8e2ff9505dcaa86f580c792d729e95a60f68ab224728070404e88db5877" },
  { key: "site permissions.ts view", was: "site permissions.ts:222 view", digest: "76db65c423248fdb5e63929ff2c185e02001695c32858b71f5cc128b6bc6af71" },
  { key: "site permissions.ts agent", was: "site permissions.ts:243 agent", digest: "80e80384a2ba40e269bf07ba3893a7d3f7ceb4d434a7539021c8bfa7fb51f44a" },
  { key: "site grant-bound.ts grantOverreach", was: "site grant-bound.ts:106 grantOverreach", digest: "44ef61a4215d48d8d70528ba79c316174044e5a966e534560a0a463403d631f2" },
  { key: "site grant-bound.ts channelCeiling", was: "site grant-bound.ts:129 channelCeiling", digest: "0ab780a22c8f3a1d317e02a5ed71718e6258cb196cd286163744345180a235a7" },
  { key: "site provision-jwt.ts mintCreds", was: "site provision-jwt.ts:769 mintCreds", digest: "58fe7b1af2b050fd235d624e001c056c958866fe9572d18e2d446988d5b34ebc" },
  { key: "site provision-jwt.ts listing mint rows (a binding on permissionsFor)", was: "site provision-jwt.ts:853 listing mint rows (a binding on permissionsFor)", digest: "da63bc64fcd7ddce2acbb4dff7d3220056c36cc84be2644a1cc5aabe2f031321" },
  { key: "site provision-jwt.ts mintPublicUserJwt", was: "site provision-jwt.ts:928 mintPublicUserJwt", digest: "1a848d09b12578c6081fafe626fac1a78cdba5e87ce4bed01dab2445ccebf1f9" },
  { key: "site workspace endpoint-caller.ts standalone caller", was: "site workspace endpoint-caller.ts:129 standalone caller", digest: "986c7de93c75958dcaa80a80e1c54cd0b01923e3be2ba17e25405b069c2f8a9f" },
];

type KeyedDiff = { readonly missing: string[]; readonly extra: string[]; readonly different: string[] };

/** Every key that `actual` lacks, that it adds, or whose digest it changes, each by name. */
export function keyedDiff(expected: ReadonlyMap<string, string>, actual: ReadonlyMap<string, string>): KeyedDiff {
  const missing = [...expected.keys()].filter(key => !actual.has(key));
  const extra = [...actual.keys()].filter(key => !expected.has(key));
  const different = [...expected].filter(([key, digest]) => actual.has(key) && actual.get(key) !== digest).map(([key]) => key);
  return { missing, extra, different };
}
