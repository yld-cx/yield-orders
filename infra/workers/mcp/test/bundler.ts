import assert from "node:assert/strict";
import {
  custom,
  encodeFunctionData,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import {
  createBundlerClient,
  entryPoint06Abi,
  entryPoint06Address,
  getUserOperationHash,
} from "viem/account-abstraction";

export function forkBundler(
  rpc: PublicClient,
  chain: Chain,
  beneficiary: Address,
  submit: (target: Address, data: Hex) => Promise<Hex>,
) {
  const operations = new Map<Hex, { operation: object; receipt: object }>();
  let dropResponse = false;
  const bundler = createBundlerClient({
    client: rpc,
    chain,
    transport: custom(
      {
        async request({ method, params }) {
          if (method === "eth_chainId") return toHex(chain.id);
          if (method === "eth_supportedEntryPoints")
            return [entryPoint06Address];
          if (method === "eth_estimateUserOperationGas")
            return {
              callGasLimit: "0x2dc6c0",
              verificationGasLimit: "0x493e0",
              preVerificationGas: "0x186a0",
            };
          if (method === "eth_getUserOperationByHash")
            return operations.get(params[0])?.operation ?? null;
          if (method === "eth_getUserOperationReceipt")
            return operations.get(params[0])?.receipt ?? null;
          assert.equal(method, "eth_sendUserOperation");
          const [raw, entryPoint] = params;
          assert.equal(entryPoint, entryPoint06Address);
          assert.equal(raw.paymasterAndData, "0x");
          assert.equal(raw.initCode, "0x");
          const userOperation = {
            sender: raw.sender,
            nonce: BigInt(raw.nonce),
            initCode: raw.initCode,
            callData: raw.callData,
            callGasLimit: BigInt(raw.callGasLimit),
            verificationGasLimit: BigInt(raw.verificationGasLimit),
            preVerificationGas: BigInt(raw.preVerificationGas),
            maxFeePerGas: BigInt(raw.maxFeePerGas),
            maxPriorityFeePerGas: BigInt(raw.maxPriorityFeePerGas),
            paymasterAndData: raw.paymasterAndData,
            signature: raw.signature,
          };
          const userOpHash = getUserOperationHash({
            chainId: chain.id,
            entryPointVersion: "0.6",
            entryPointAddress: entryPoint06Address,
            userOperation,
          });
          assert.ok(
            !operations.has(userOpHash),
            "UserOperation was submitted twice",
          );
          const transactionHash = await submit(
            entryPoint06Address,
            encodeFunctionData({
              abi: entryPoint06Abi,
              functionName: "handleOps",
              args: [[userOperation], beneficiary],
            }),
          );
          const transaction = await rpc.getTransactionReceipt({
            hash: transactionHash,
          });
          const [event] = parseEventLogs({
            abi: entryPoint06Abi,
            eventName: "UserOperationEvent",
            logs: transaction.logs,
          });
          assert.equal(event.args.userOpHash, userOpHash);
          const receipt = await rpc.request({
            method: "eth_getTransactionReceipt",
            params: [transactionHash],
          });
          assert.ok(receipt);
          operations.set(userOpHash, {
            operation: {
              userOperation: raw,
              entryPoint,
              transactionHash,
              blockHash: receipt.blockHash,
              blockNumber: receipt.blockNumber,
            },
            receipt: {
              userOpHash,
              entryPoint,
              sender: raw.sender,
              nonce: raw.nonce,
              paymaster: zeroAddress,
              success: event.args.success,
              actualGasCost: toHex(event.args.actualGasCost),
              actualGasUsed: toHex(event.args.actualGasUsed),
              receipt,
              logs: receipt.logs,
            },
          });
          if (dropResponse)
            throw new Error(
              "The local bundler lost its response after submission",
            );
          return userOpHash;
        },
      },
      { retryCount: 0 },
    ),
  });
  return {
    bundler,
    dropNextResponse: () => {
      dropResponse = true;
    },
    resetResponse: () => {
      dropResponse = false;
    },
  };
}
