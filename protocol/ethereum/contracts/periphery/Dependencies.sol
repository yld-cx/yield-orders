// SPDX-License-Identifier: MIT
pragma solidity ^0.8.38;

library PeripheryDependencies {
    error UnsupportedChain();

    address internal constant CORE = 0x00005bb92400ff0D6FF5683aF63C61FBE56f29b0;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant MULTISEND = 0x9641d764fc13c8B624c04430C7356C1C7C8102e2;
    address internal constant SINGLETON = 0x41675C099F32341bf84BFc5382aF534df5C7461a;
    bytes32 internal constant PROXY_HASH = 0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c;

    function morpho() internal view returns (address) {
        if (block.chainid == 1 || block.chainid == 8453) return 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
        if (block.chainid == 4663) return 0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010;
        revert UnsupportedChain();
    }

    function router() internal view returns (address) {
        if (block.chainid == 1) return 0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85;
        if (block.chainid == 8453) return 0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40;
        if (block.chainid == 4663) return 0x204FAca1764B154221e35c0d20aBb3c525710498;
        revert UnsupportedChain();
    }

    function usdToken() internal view returns (address) {
        if (block.chainid == 1) return 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
        if (block.chainid == 8453) return 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
        if (block.chainid == 4663) return address(bytes20(hex"5fc5360d0400a0fd4f2af552add042d716f1d168"));
        revert UnsupportedChain();
    }
}
