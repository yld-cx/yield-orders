import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  concatHex,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  getCreate2Address,
  isAddressEqual,
  keccak256,
  padHex,
  parseAbi,
  parseAbiItem,
  parseEventLogs,
  slice,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import {
  artifactGraph,
  products,
  type Artifact,
  type ComponentName,
  type Positions,
  type Primitive,
  type Product,
  type References,
} from "./artifact-graph.ts";

export type { ComponentName } from "./artifact-graph.ts";

export const PROTOCOL_VERSION = "0.7";

export const DeployAction = {
  Mine: "mine",
  Plan: "plan",
  Check: "check",
  Deploy: "deploy",
  Verify: "verify",
} as const;

export type DeployAction = (typeof DeployAction)[keyof typeof DeployAction];

export function parseDeployAction(value: string | undefined): DeployAction {
  const action = Object.values(DeployAction).find((candidate) => candidate === value);
  if (!action) throw new Error("Use a deployment command from package.json");
  return action;
}

export const CREATE_X_ADDRESS = "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed";
export const CREATE_X_RUNTIME_HASH = "0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f";
export const CREATE_X_INIT_CODE_HASH = "0x12ec861579b63a3ab9db3b5a23c57d56402ad3061475b088f17054e2f2daf22f";
const CREATE3_PROXY_INIT_CODE_HASH = keccak256("0x67363d3d37363d34f03d5260086018f3");
const factoryFunctions = parseAbi([
  "function deployCreate3(bytes32 salt, bytes initCode) payable returns (address)",
  "function computeCreate3Address(bytes32 salt) view returns (address)",
]);
const creationEvent = parseAbiItem("event ContractCreation(address indexed newContract)");
const proxyEvent = parseAbiItem(
  "event Create3ProxyContractCreation(address indexed newContract, bytes32 indexed salt)",
);
const factoryEvents = [creationEvent, proxyEvent] as const;

export const NETWORKS = { base: 8453, ethereum: 1, robinhood: 4663 } as const;
export type ChainId = (typeof NETWORKS)[keyof typeof NETWORKS];
export type Target = ComponentName | "all";
type Links = Record<string, Address>;
type Identity = { salt: Hex; address: Address };
type Pin = Identity & { initCodeHash: Hash; runtimeCodeHash: Hash };
type Deployment = { deploymentBlock: number; transactionHash: Hash };
export type ComponentRecord = Partial<Pin> & {
  addressPrefix?: Hex;
  deployments?: Partial<Record<ChainId, Deployment>>;
};
type InfrastructurePin = { address: Address; runtimeCodeHash: Hash };
export const SAFE_COMPONENTS = [
  "singleton",
  "singletonL2",
  "proxyFactory",
  "fallbackHandler",
  "multiSend",
  "multiSendCallOnly",
] as const;
export type Manifest = {
  version: string;
  feeTo: Address | null;
  infra: {
    CreateX: InfrastructurePin & { method: "CREATE3" };
    Safe: { version: string } & Record<(typeof SAFE_COMPONENTS)[number], InfrastructurePin | null>;
  };
  libraries: Partial<Record<Primitive, ComponentRecord>>;
  contracts: Record<Product, ComponentRecord>;
};
export type PlannedContract = {
  name: ComponentName;
  source: string;
  pin: Pin;
  proxy: Address;
  guardedSalt: Hash;
  calldata: Hex;
  constructorArgs: readonly unknown[];
  links: Links;
};
export type DeploymentPlan = { contracts: PlannedContract[]; selected: Set<ComponentName> };

const manifestPath = new URL("../deployments/config.json", import.meta.url);
const tempPath = new URL("../deployments/.config.json.tmp", import.meta.url);
const lockPath = new URL("../deployments/.config.json.lock", import.meta.url);
const saltNamespace = "yld.cx";
const hashPattern = /^0x[0-9a-f]{64}$/i;
const prefixPattern = /^0x[0-9a-f]{1,6}$/i;

export function component(manifest: Manifest, name: ComponentName): ComponentRecord {
  const record =
    (manifest.contracts as Partial<Record<ComponentName, ComponentRecord>>)[name] ??
    (manifest.libraries as Partial<Record<ComponentName, ComponentRecord>>)[name];
  if (!record) throw new Error(`Missing component configuration for ${name}`);
  return record;
}

export async function readManifest(): Promise<Manifest> {
  const manifest: Manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const factory = manifest.infra?.CreateX;
  if (
    Object.keys(manifest).sort().join(",") !== "contracts,feeTo,infra,libraries,version" ||
    manifest.version !== PROTOCOL_VERSION ||
    factory?.method !== "CREATE3" ||
    factory.address !== CREATE_X_ADDRESS ||
    factory.runtimeCodeHash !== CREATE_X_RUNTIME_HASH ||
    manifest.infra.Safe?.version !== "1.5.0"
  )
    throw new Error("Invalid v0.7 deployment manifest");
  if (manifest.feeTo !== null) requiredAddress(manifest.feeTo, "feeTo");
  for (const key of SAFE_COMPONENTS) {
    const pin = manifest.infra.Safe[key];
    if (pin === null) continue;
    if (!pin || !hashPattern.test(pin.runtimeCodeHash)) throw new Error(`Invalid Safe ${key} runtime pin`);
    requiredAddress(pin.address, `Safe ${key}`);
  }
  if (
    Object.keys(manifest.contracts ?? {}).length !== products.length ||
    products.some((name) => !manifest.contracts[name])
  ) {
    throw new Error("Manifest must configure all three protocol contracts");
  }
  const graph = await artifactGraph();
  const expectedLibraries = graph
    .filter((item) => item.library)
    .map((item) => item.name)
    .sort();
  if (
    Object.keys(manifest.libraries ?? {})
      .sort()
      .join(",") !== expectedLibraries.join(",")
  ) {
    throw new Error("Manifest libraries differ from the artifact graph");
  }
  for (const { name } of graph) validateRecord(component(manifest, name), name);
  return manifest;
}

function validateRecord(record: ComponentRecord, name: ComponentName): void {
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    Object.keys(record).some(
      (key) => !["addressPrefix", "salt", "address", "initCodeHash", "runtimeCodeHash", "deployments"].includes(key),
    )
  ) {
    throw new Error(`Invalid component record for ${name}`);
  }
  if (record.addressPrefix !== undefined && !prefixPattern.test(record.addressPrefix))
    throw new Error(`Invalid address prefix for ${name}`);
  if ((record.salt === undefined) !== (record.address === undefined))
    throw new Error(`Incomplete address pin for ${name}`);
  if (record.salt !== undefined) predictAddress(record.salt);
  if (record.address !== undefined) requiredAddress(record.address, `${name} address`);
  if (
    (record.initCodeHash === undefined) !== (record.runtimeCodeHash === undefined) ||
    (record.initCodeHash !== undefined &&
      (!record.address || !hashPattern.test(record.initCodeHash) || !hashPattern.test(record.runtimeCodeHash!)))
  )
    throw new Error(`Invalid bytecode pins for ${name}`);
  if (record.deployments !== undefined) {
    if (
      !record.initCodeHash ||
      !record.deployments ||
      typeof record.deployments !== "object" ||
      Array.isArray(record.deployments)
    )
      throw new Error(`Invalid receipts for ${name}`);
    for (const [chain, receipt] of Object.entries(record.deployments)) {
      if (
        !Object.values(NETWORKS).some((id) => String(id) === chain) ||
        !receipt ||
        !Number.isSafeInteger(receipt.deploymentBlock) ||
        receipt.deploymentBlock < 1 ||
        !hashPattern.test(receipt.transactionHash)
      )
        throw new Error(`Invalid ${name} receipt on chain ${chain}`);
    }
  }
}

export async function withManifestLock<T>(task: () => Promise<T>): Promise<T> {
  const lock = await open(lockPath, "wx");
  try {
    await lock.writeFile(`${process.pid}\n`);
    return await task();
  } finally {
    await lock.close();
    await rm(lockPath);
  }
}

export async function saveManifest(manifest: Manifest): Promise<void> {
  await writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await rename(tempPath, manifestPath);
}

function requiredAddress(value: Address | null, label: string): Address {
  if (value === null || isAddressEqual(getAddress(value), zeroAddress)) throw new Error(`Set ${label} in config.json`);
  return getAddress(value);
}

export function deriveSalt(version: string, name: ComponentName, index = 0n): Hex {
  const domain = encodeAbiParameters(
    [{ type: "string" }, { type: "string" }, { type: "string" }, { type: "uint256" }],
    [saltNamespace, version, name, index],
  );
  return concatHex([zeroAddress, "0x00", slice(keccak256(domain), 0, 11)]);
}

export function predictAddress(salt: Hex) {
  if (!/^0x0{42}[0-9a-f]{22}$/i.test(salt)) throw new Error("CREATE3 salt requires the zero-address/0x00 layout");
  const guardedSalt = keccak256(salt);
  const proxy = getCreate2Address({
    from: CREATE_X_ADDRESS,
    salt: guardedSalt,
    bytecodeHash: CREATE3_PROXY_INIT_CODE_HASH,
  });
  return { salt, guardedSalt, proxy, address: getContractAddress({ from: proxy, nonce: 1n }) };
}

export function findSalt(version: string, name: ComponentName, prefix: Hex | undefined, start: bigint, count: bigint) {
  if (prefix !== undefined && !prefixPattern.test(prefix))
    throw new Error("The address prefix must contain 1–6 hexadecimal digits");
  if (start < 0n || count < 1n || count > 1_000_000n)
    throw new Error("Select a nonnegative start and 1–1000000 attempts");
  for (let index = start; index < start + count; ++index) {
    const result = predictAddress(deriveSalt(version, name, index));
    if (!prefix || result.address.toLowerCase().startsWith(prefix.toLowerCase())) return { ...result, index };
  }
  return { next: start + count };
}

export type MiningOptions = { start: bigint; count: bigint };

async function resolve(manifest: Manifest, target: Target, mining?: MiningOptions) {
  const graph = await artifactGraph();
  const byName = new Map(graph.map((item) => [item.name, item]));
  if (target !== "all" && !byName.has(target)) throw new Error(`Unknown deployment target ${target}`);
  const selected = new Set<ComponentName>();
  function visit(name: ComponentName, scope: Set<ComponentName>) {
    if (scope.has(name)) return;
    scope.add(name);
    for (const dependency of byName.get(name)!.links) visit(dependency, scope);
  }
  if (target === "all") for (const product of products) visit(product, selected);
  else visit(target, selected);
  const required = new Set(selected);
  if (selected.has("YieldLens") || selected.has("YieldFlash")) visit("YieldOrders", required);
  const entries = graph
    .filter((entry) => required.has(entry.name))
    .map((item) => {
      const record = component(manifest, item.name);
      validateRecord(record, item.name);
      let salt = record.salt;
      if (!salt && record.addressPrefix) {
        if (!mining || !selected.has(item.name))
          throw new Error(`Plan and pin the ${item.name} salt before using it as a dependency`);
        const result = findSalt(manifest.version, item.name, record.addressPrefix, mining.start, mining.count);
        if ("next" in result)
          throw new Error(`No ${item.name} vanity salt found. Resume with YLD_SALT_START=${result.next}`);
        salt = result.salt;
      }
      const identity = predictAddress(salt ?? deriveSalt(manifest.version, item.name));
      if (record.address && !isAddressEqual(identity.address, record.address))
        throw new Error(`${item.name} predicted address differs from its pin`);
      if (record.addressPrefix && !identity.address.toLowerCase().startsWith(record.addressPrefix.toLowerCase())) {
        throw new Error(`${item.name} address must start with ${record.addressPrefix}`);
      }
      return { ...item, identity };
    });
  const addresses = new Set(entries.map(({ identity }) => identity.address));
  if (addresses.size !== entries.length) throw new Error("Duplicate CREATE3 address");
  return { entries, selected };
}

export async function addressPlan(manifest: Manifest, target: Target) {
  const { entries, selected } = await resolve(manifest, target);
  return entries.map(({ name, identity }) => ({
    name,
    salt: identity.salt,
    address: identity.address,
    dependencyOnly: !selected.has(name),
  }));
}

function replace(code: Hex, positions: Positions, value: Hex): Hex {
  let result = code;
  for (const { start, length } of positions) {
    const first = 2 + 2 * start;
    const end = first + 2 * length;
    if (value.length !== 2 + 2 * length || end > code.length) throw new Error("Invalid bytecode reference");
    result = `${result.slice(0, first)}${value.slice(2).toLowerCase()}${result.slice(end)}` as Hex;
  }
  return result;
}

function link(code: Hex, references: References, links: Links): Hex {
  let linked = code;
  for (const group of Object.values(references)) {
    for (const [name, positions] of Object.entries(group)) {
      if (!links[name]) throw new Error(`Unresolved library ${name}`);
      linked = replace(linked, positions, links[name]);
    }
  }
  if (!/^0x(?:[a-f0-9]{2})+$/i.test(linked)) throw new Error("Unresolved or empty deployment bytecode");
  return linked;
}

function runtimeHash(artifact: Artifact, links: Links, immutableKey: string | null, value: Address): Hash {
  let deployed = link(artifact.deployedBytecode, artifact.deployedLinkReferences, links);
  const keys = Object.keys(artifact.immutableReferences);
  if (immutableKey === "library_deploy_address" && keys.length === 0) return keccak256(deployed);
  if (
    keys.length !== 1 ||
    (immutableKey !== null && keys[0] !== immutableKey) ||
    (immutableKey === null && keys[0] === "library_deploy_address")
  ) {
    throw new Error("Unexpected immutable layout in deployed bytecode");
  }
  deployed = replace(deployed, artifact.immutableReferences[keys[0]], padHex(value, { size: 32 }));
  return keccak256(deployed);
}

export async function buildPlan(
  manifest: Manifest,
  target: Target = "all",
  mining?: MiningOptions,
): Promise<DeploymentPlan> {
  const { entries, selected } = await resolve(manifest, target, mining);
  const feeTo =
    selected.has("YieldOrders") || entries.some(({ name }) => name === "YieldOrders")
      ? requiredAddress(manifest.feeTo, "feeTo")
      : null;
  const addresses = Object.fromEntries(entries.map(({ name, identity }) => [name, identity.address]));
  const contracts = entries.map(({ name, source, artifact, library, links: dependencies, identity }) => {
    const { salt, guardedSalt, proxy, address } = identity;
    if (name === "YieldOrders" && isAddressEqual(feeTo!, address)) throw new Error("feeTo cannot be YieldOrders");
    const immutableValue = library ? address : name === "YieldOrders" ? feeTo! : addresses.YieldOrders;
    const constructorArgs = library ? [] : [immutableValue];
    const expectedArity = artifact.abi.find((entry) => entry.type === "constructor")?.inputs ?? [];
    if (expectedArity.length !== constructorArgs.length || expectedArity.some((entry) => entry.type !== "address")) {
      throw new Error(`Unexpected constructor layout for ${name}`);
    }
    const links: Links = Object.fromEntries(dependencies.map((name) => [name, addresses[name]]));
    const initCode = encodeDeployData({
      abi: artifact.abi,
      bytecode: link(artifact.bytecode, artifact.linkReferences, links),
      args: constructorArgs,
    });
    const pin = {
      address,
      salt,
      initCodeHash: keccak256(initCode),
      runtimeCodeHash: runtimeHash(artifact, links, library ? "library_deploy_address" : null, immutableValue),
    };
    return {
      name,
      source: `${source}:${name}`,
      pin,
      proxy,
      guardedSalt,
      constructorArgs,
      links,
      calldata: encodeFunctionData({ abi: factoryFunctions, functionName: "deployCreate3", args: [salt, initCode] }),
    };
  });
  return { contracts, selected };
}

export function pinPlan(manifest: Manifest, plan: DeploymentPlan): void {
  for (const { name, pin } of plan.contracts) {
    const record = component(manifest, name);
    if (record.initCodeHash || !plan.selected.has(name)) assertPin(record, name, pin);
    else Object.assign(record, pin, { deployments: {} });
  }
}

export function assertPins(manifest: Manifest, plan: DeploymentPlan): void {
  for (const { name, pin } of plan.contracts) assertPin(component(manifest, name), name, pin);
}

function assertPin(record: ComponentRecord, name: ComponentName, pin: Pin): void {
  for (const key of Object.keys(pin) as (keyof Pin)[]) {
    if (record[key]?.toLowerCase() !== pin[key].toLowerCase()) {
      throw new Error(`${name} ${key} differs from its manifest pin`);
    }
  }
}

export async function checkFactory(client: PublicClient, chainId: number, contracts: PlannedContract[]): Promise<void> {
  if ((await client.getChainId()) !== chainId) throw new Error("RPC chain ID differs from the deployment target");
  const code = await client.getCode({ address: CREATE_X_ADDRESS });
  if (!code || keccak256(code) !== CREATE_X_RUNTIME_HASH) throw new Error("CreateX runtime differs from its pin");
  for (const { name, pin, guardedSalt } of contracts) {
    const address = await client.readContract({
      address: CREATE_X_ADDRESS,
      abi: factoryFunctions,
      functionName: "computeCreate3Address",
      args: [guardedSalt],
    });
    if (!isAddressEqual(address, pin.address)) throw new Error(`${name} CreateX address differs from the plan`);
  }
}

export async function checkSafe(client: PublicClient, manifest: Manifest): Promise<void> {
  const abi = parseAbi(["function VERSION() view returns (string)"]);
  for (const key of SAFE_COMPONENTS) {
    const pin = manifest.infra.Safe[key];
    if (!pin) throw new Error(`Safe v1.5.0 ${key} is unconfigured`);
    const code = await client.getCode({ address: pin.address });
    if (!code || keccak256(code) !== pin.runtimeCodeHash)
      throw new Error(`Safe v1.5.0 ${key} runtime differs from its pin`);
    if (key === "singleton" || key === "singletonL2") {
      const version = await client.readContract({ address: pin.address, abi, functionName: "VERSION" });
      if (version !== manifest.infra.Safe.version) throw new Error(`Safe ${key} VERSION mismatch`);
    }
  }
}

async function hasRuntime(client: PublicClient, contract: PlannedContract, blockNumber?: bigint): Promise<boolean> {
  const code = await client.getCode({ address: contract.pin.address, blockNumber });
  if (!code || code === "0x") return false;
  if (keccak256(code) !== contract.pin.runtimeCodeHash)
    throw new Error(`${contract.name} runtime differs from its pin`);
  return true;
}

async function verifyReceipt(
  client: PublicClient,
  contract: PlannedContract,
  receipt: TransactionReceipt,
): Promise<Deployment> {
  const [tx, block] = await Promise.all([
    client.getTransaction({ hash: receipt.transactionHash }),
    client.getBlock({ blockNumber: receipt.blockNumber }),
  ]);
  // CREATE3 alone does not commit to constructor input. Check the original calldata as well as runtime.
  if (
    receipt.status !== "success" ||
    block.hash !== receipt.blockHash ||
    tx.blockHash !== receipt.blockHash ||
    !tx.to ||
    !isAddressEqual(tx.to, CREATE_X_ADDRESS) ||
    keccak256(tx.input) !== keccak256(contract.calldata) ||
    tx.value !== 0n
  ) {
    throw new Error(`${contract.name} deployment transaction differs from the plan`);
  }
  const logs = parseEventLogs({
    abi: factoryEvents,
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, CREATE_X_ADDRESS)),
  });
  const created = logs.some(
    (log) => log.eventName === "ContractCreation" && isAddressEqual(log.args.newContract, contract.pin.address),
  );
  const proxy = logs.some(
    (log) =>
      log.eventName === "Create3ProxyContractCreation" &&
      isAddressEqual(log.args.newContract, contract.proxy) &&
      log.args.salt === contract.guardedSalt,
  );
  if (!created || !proxy || !(await hasRuntime(client, contract, receipt.blockNumber))) {
    throw new Error(`Missing verified CREATE3 deployment evidence for ${contract.name}`);
  }
  const deploymentBlock = Number(receipt.blockNumber);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1) throw new Error("Invalid deployment block height");
  return { deploymentBlock, transactionHash: receipt.transactionHash };
}

export async function existingDeployment(
  client: PublicClient,
  contract: PlannedContract,
  recorded: Deployment | null,
  confirmations = 2,
): Promise<Deployment | null> {
  if (!(await hasRuntime(client, contract))) {
    if (recorded) throw new Error(`Recorded ${contract.name} runtime is missing`);
    const proxyCode = await client.getCode({ address: contract.proxy });
    if ((proxyCode && proxyCode !== "0x") || (await client.getTransactionCount({ address: contract.proxy })) > 0) {
      throw new Error(`${contract.name} CREATE3 proxy is consumed; a new explicit salt plan is required`);
    }
    return null;
  }
  const head = await client.getBlockNumber({ cacheTime: 0 });
  let end = head - BigInt(confirmations - 1);
  if (end < 1n || !(await hasRuntime(client, contract, end))) {
    throw new Error(`Wait for ${confirmations} confirmations of ${contract.name}`);
  }
  if (recorded) {
    const receipt = await client.getTransactionReceipt({ hash: recorded.transactionHash });
    if (receipt.blockNumber !== BigInt(recorded.deploymentBlock) || receipt.blockNumber > end) {
      throw new Error(`${contract.name} receipt block differs from the manifest or lacks confirmations`);
    }
    return verifyReceipt(client, contract, receipt);
  }

  // Recover a confirmed deployment after interruption before recording its receipt.
  let start = 1n;
  while (start < end) {
    const middle = (start + end) / 2n;
    if (await hasRuntime(client, contract, middle)) end = middle;
    else start = middle + 1n;
  }
  const logs = await client.getLogs({
    address: CREATE_X_ADDRESS,
    event: creationEvent,
    args: { newContract: contract.pin.address },
    fromBlock: start,
    toBlock: start,
  });
  const hash = logs[0]?.transactionHash;
  if (logs.length !== 1 || !hash) throw new Error(`Cannot recover ${contract.name} CreateX receipt`);
  return verifyReceipt(client, contract, await client.getTransactionReceipt({ hash }));
}

export async function sendDeployment(
  client: PublicClient,
  contract: PlannedContract,
  send: (calldata: Hex) => Promise<Hash>,
  confirmations = 2,
): Promise<Deployment> {
  const hash = await send(contract.calldata);
  const receipt = await client.waitForTransactionReceipt({ hash, confirmations });
  return verifyReceipt(client, contract, receipt);
}
