import { createPublicClient, createWalletClient, http, erc20Abi, parseUnits, formatUnits } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { bsc, mainnet, base } from 'viem/chains'
import { secp256k1 } from '@noble/curves/secp256k1'
import bs58 from 'bs58'
import { createOptionalServiceClient } from '@/lib/supabase/admin'
import { fetchWalletDepositConfig } from '@/lib/db/settings'
import { OFFICIAL_WALLET_DEPOSIT_CONFIG, parseWalletDepositConfig, type WalletDepositConfig } from '@/lib/wallet/deposit-config'
import { deriveAddress, deriveEvmPrivateKey, deriveTronPrivateKey, deriveSolanaKeypair, type HdNetwork } from './hd-wallet'

// The treasury config is the same for every wallet in a sweep listing; read
// it once per 30 seconds instead of once per wallet.
let walletsConfigCache: { at: number; value: Promise<WalletDepositConfig> } | null = null

const CANONICAL_EVM_TREASURY = '0x467da810050d0e426875D350C6Ae10e4508f4eD1'

async function readWalletConfigFromService(): Promise<WalletDepositConfig | null> {
  const db = createOptionalServiceClient()
  if (!db) return null
  const { data, error } = await db
    .from('platform_settings')
    .select('value')
    .eq('key', 'wallets')
    .maybeSingle()
  if (error || !data?.value) return null
  try {
    return parseWalletDepositConfig(data.value)
  } catch {
    return null
  }
}

function applyCanonicalEvmTreasury(config: WalletDepositConfig): WalletDepositConfig {
  return {
    ...config,
    bep20: { ...config.bep20, address: CANONICAL_EVM_TREASURY },
    erc20: { ...config.erc20, address: CANONICAL_EVM_TREASURY },
    base: { ...config.base, address: CANONICAL_EVM_TREASURY },
  }
}

async function getWalletsConfigSafe(): Promise<WalletDepositConfig> {
  if (walletsConfigCache && Date.now() - walletsConfigCache.at < 30_000) return walletsConfigCache.value
  const value = readWalletConfigFromService()
    .catch(() => null)
    .then((config) => config ?? fetchWalletDepositConfig().catch(() => OFFICIAL_WALLET_DEPOSIT_CONFIG))
    .then((config) => applyCanonicalEvmTreasury(config))
  walletsConfigCache = { at: Date.now(), value }
  return value
}

// Gas price is per chain, not per wallet: share it for 15 seconds.
const gasPriceCache = new Map<string, { at: number; value: Promise<bigint> }>()

function sharedGasPrice(network: string, read: () => Promise<bigint>) {
  const hit = gasPriceCache.get(network)
  if (hit && Date.now() - hit.at < 15_000) return hit.value
  const value = read().catch(() => BigInt(3000000000))
  gasPriceCache.set(network, { at: Date.now(), value })
  return value
}

// ---------------------------------------------------------------------------
// Types & Config
// ---------------------------------------------------------------------------

export type SweepNetwork = 'trc20' | 'bep20' | 'erc20' | 'base' | 'sol'
export type SweepToken = 'USDT' | 'USDC'

// ---------------------------------------------------------------------------
// Solana Helper Configs & Queries
// ---------------------------------------------------------------------------

async function getSolanaSolBalance(rpcUrl: string, address: string): Promise<number> {
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getBalance',
        params: [address, { commitment: 'confirmed' }]
      }),
      cache: 'no-store'
    })
    if (!response.ok) return 0
    const data = (await response.json()) as { result?: { value?: number } }
    const lamports = data.result?.value ?? 0
    return lamports / 1_000_000_000 // 9 decimals
  } catch {
    return 0
  }
}

async function getSolanaUsdtBalance(rpcUrl: string, ownerAddress: string, mintAddress: string): Promise<number> {
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTokenAccountsByOwner',
        params: [
          ownerAddress,
          { mint: mintAddress },
          { encoding: 'jsonParsed', commitment: 'confirmed' }
        ]
      }),
      cache: 'no-store'
    })
    if (!response.ok) return 0
    const data = (await response.json()) as {
      result?: {
        value?: Array<{
          account?: {
            data?: {
              parsed?: {
                info?: {
                  tokenAmount?: {
                    uiAmount?: number
                  }
                }
              }
            }
          }
        }>
      }
    }
    const accounts = data.result?.value || []
    if (accounts.length === 0) return 0
    return accounts[0]?.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0
  } catch {
    return 0
  }
}

export interface SubWalletState {
  walletAddress: string
  network: SweepNetwork
  token: SweepToken
  balance: number // token balance
  nativeBalance: number // native gas currency balance (BNB, ETH, or TRX)
  nativeAsset: string // 'BNB', 'ETH', or 'TRX'
  gasFeeEstimate: number // estimated native fee
  isNativeBalanceSufficient: boolean
  treasuryAddress: string
}

export interface SweepResult {
  success: boolean
  txHash?: string
  amount: number
  gasFee: number
  treasuryAddress: string
  error?: string
}

const TRON_USDT_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const TRONGRID_BASE_URL = 'https://api.trongrid.io'

function getDerivationNetwork(network: SweepNetwork): HdNetwork {
  if (network === 'bep20' || network === 'erc20' || network === 'base') return 'evm'
  return network
}

function addressesMatch(network: SweepNetwork, expected: string, actual: string) {
  if (network === 'bep20' || network === 'erc20' || network === 'base') {
    return expected.toLowerCase() === actual.toLowerCase()
  }

  return expected === actual
}

// ---------------------------------------------------------------------------
// EVM Helper Configs
// ---------------------------------------------------------------------------

function getEvmChainConfig(network: SweepNetwork) {
  if (network === 'bep20') {
    return {
      chain: bsc,
      rpcUrl: process.env.QUICKNODE_BSC_URL || 'https://bsc-dataseed.binance.org',
      tokenContract: (process.env.BEP20_USDT_CONTRACT || '0x55d398326f99059ff775485246999027b3197955').toLowerCase(),
      decimals: 18,
      token: 'USDT' as SweepToken,
      nativeAsset: 'BNB',
    }
  } else if (network === 'erc20') {
    return {
      chain: mainnet,
      rpcUrl: process.env.QUICKNODE_ETH_URL || 'https://cloudflare-eth.com',
      tokenContract: (process.env.ERC20_USDT_CONTRACT || '0xdac17f958d2ee523a2206206994597c13d831ec7').toLowerCase(),
      decimals: 6,
      token: 'USDT' as SweepToken,
      nativeAsset: 'ETH',
    }
  } else if (network === 'base') {
    return {
      chain: base,
      rpcUrl: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
      tokenContract: (process.env.BASE_USDC_CONTRACT || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913').toLowerCase(),
      decimals: 6,
      token: 'USDC' as SweepToken,
      nativeAsset: 'ETH',
    }
  }
  throw new Error(`Unsupported EVM network: ${network}`)
}

// ---------------------------------------------------------------------------
// Tron Balance & Account Helpers (Pure HTTP to avoid heavy dependency)
// ---------------------------------------------------------------------------

async function getTronUsdtBalance(address: string): Promise<number> {
  const apiKey = process.env.TRONGRID_API_KEY
  try {
    const response = await fetch(
      `${TRONGRID_BASE_URL}/v1/accounts/${address}/tokens?token_id=${TRON_USDT_CONTRACT}`,
      {
        headers: apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {},
        cache: 'no-store',
      }
    )
    if (!response.ok) return 0
    const data = (await response.json()) as {
      data?: Array<{ balance?: string; token_decimal?: number }>
    }
    const token = data.data?.[0]
    if (!token?.balance) return 0
    const decimals = token.token_decimal ?? 6
    return Number(token.balance) / Math.pow(10, decimals)
  } catch {
    return 0
  }
}

async function getTronTrxBalance(address: string): Promise<number> {
  const apiKey = process.env.TRONGRID_API_KEY
  try {
    const response = await fetch(`${TRONGRID_BASE_URL}/wallet/getaccount`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}),
      },
      body: JSON.stringify({ address, visible: true }),
      cache: 'no-store',
    })
    if (!response.ok) return 0
    const data = (await response.json()) as { balance?: number }
    return (data.balance ?? 0) / 1_000_000 // Convert SUN to TRX
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------------------
// Exported Core Service
// ---------------------------------------------------------------------------

export class SweepService {
  /**
   * Fetch the current on-chain balance, native gas balance, and dynamic gas/fee estimates
   */
  static async fetchSubWalletState(
    network: SweepNetwork,
    walletAddress: string
  ): Promise<SubWalletState> {
    const walletsConfig = await getWalletsConfigSafe()
    const treasuryAddress = walletsConfig[network]?.address
    if (!treasuryAddress) {
      throw new Error(`Treasury address not configured for network ${network}`)
    }

    if (network === 'trc20') {
      const [balance, nativeBalance] = await Promise.all([
        getTronUsdtBalance(walletAddress),
        getTronTrxBalance(walletAddress),
      ])
      
      // Typical TRC20 USDT transfer consumes about 32 TRX (if recipient has USDT) or 65 TRX
      // We will set a safe estimation of 40 TRX for the display
      const gasFeeEstimate = 40.0 
      const isNativeBalanceSufficient = nativeBalance >= gasFeeEstimate

      return {
        walletAddress,
        network,
        token: 'USDT',
        balance,
        nativeBalance,
        nativeAsset: 'TRX',
        gasFeeEstimate,
        isNativeBalanceSufficient,
        treasuryAddress,
      }
    } else if (network === 'sol') {
      const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'
      const mintAddress = process.env.SOLANA_USDT_MINT || 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
      const [balance, nativeBalance] = await Promise.all([
        getSolanaUsdtBalance(rpcUrl, walletAddress, mintAddress),
        getSolanaSolBalance(rpcUrl, walletAddress),
      ])
      
      // Safe SOL fee estimation is 0.00001 SOL
      const gasFeeEstimate = 0.00001
      const isNativeBalanceSufficient = nativeBalance >= gasFeeEstimate

      return {
        walletAddress,
        network,
        token: 'USDT',
        balance,
        nativeBalance,
        nativeAsset: 'SOL',
        gasFeeEstimate,
        isNativeBalanceSufficient,
        treasuryAddress,
      }
    } else {
      // EVM (BEP20 / ERC20 / Base)
      const { chain, rpcUrl, tokenContract, decimals, token, nativeAsset } = getEvmChainConfig(network)
      const publicClient = createPublicClient({
        chain,
        transport: http(rpcUrl),
      })

      const [balanceRaw, nativeBalanceRaw] = await Promise.all([
        publicClient.readContract({
          address: tokenContract as `0x${string}`,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [walletAddress as `0x${string}`],
        }).catch(() => BigInt(0)),
        publicClient.getBalance({
          address: walletAddress as `0x${string}`,
        }).catch(() => BigInt(0)),
      ])

      const balance = Number(formatUnits(balanceRaw, decimals))
      const nativeBalance = Number(formatUnits(nativeBalanceRaw, 18))

      // Estimate Gas limit
      let gasEstimate = BigInt(65000) // safe fallback
      if (balanceRaw > BigInt(0)) {
        try {
          gasEstimate = await publicClient.estimateContractGas({
            address: tokenContract as `0x${string}`,
            account: walletAddress as `0x${string}`,
            abi: erc20Abi,
            functionName: 'transfer',
            args: [treasuryAddress as `0x${string}`, balanceRaw],
          } as any)
        } catch {
          // Fallback to standard transfer gas if estimation fails (e.g. sender has 0 native gas)
          gasEstimate = BigInt(65000)
        }
      }

      // Estimate Gas Price
      // 3 gwei fallback inside sharedGasPrice.
      const gasPrice = await sharedGasPrice(network, () => publicClient.getGasPrice())

      const totalGasCostRaw = gasEstimate * gasPrice
      const gasFeeEstimate = Number(formatUnits(totalGasCostRaw, 18))
      const isNativeBalanceSufficient = nativeBalance >= gasFeeEstimate

      return {
        walletAddress,
        network,
        token,
        balance,
        nativeBalance,
        nativeAsset,
        gasFeeEstimate,
        isNativeBalanceSufficient,
        treasuryAddress,
      }
    }
  }

  /**
   * Securely executes the manual sweep under strict locks and validations
   */
  static async executeSweep(
    adminId: string,
    userId: string,
    derivationIndex: number,
    network: SweepNetwork,
    token: SweepToken,
    walletAddress: string
  ): Promise<SweepResult> {
    const adminSupabase = createOptionalServiceClient()
    if (!adminSupabase) {
      throw new Error('Supabase client with service role key is required to execute sweeps.')
    }

    // 1. Fetch dynamic config & validate destination treasury address
    const walletsConfig = await getWalletsConfigSafe()
    const treasuryAddress = walletsConfig[network]?.address
    if (!treasuryAddress) {
      throw new Error(`Treasury address is not configured for network ${network}`)
    }

    const derivedAddress = deriveAddress(getDerivationNetwork(network), derivationIndex)
    if (!addressesMatch(network, derivedAddress, walletAddress)) {
      throw new Error('Wallet address does not match the requested derivation index.')
    }

    // 2. Fetch on-chain balances
    const walletState = await this.fetchSubWalletState(network, walletAddress)
    if (walletState.balance <= 0) {
      throw new Error('This sub-wallet has 0 balance to sweep.')
    }

    if (!walletState.isNativeBalanceSufficient) {
      throw new Error(
        `Insufficient native fee balance to perform sweep. Wallet has ${walletState.nativeBalance} ${walletState.nativeAsset} but needs at least ${walletState.gasFeeEstimate} ${walletState.nativeAsset} for gas.`
      )
    }

    // 3. Acquire a database lock by inserting a 'pending' log entry
    // The unique index (wallet_address, network) WHERE status = 'pending' protects against race conditions
    let sweepLogId: string
    try {
      const { data: insertData, error: insertError } = await adminSupabase
        .from('treasury_sweeps')
        .insert({
          admin_id: adminId,
          user_id: userId,
          wallet_address: walletAddress,
          network,
          token,
          amount: walletState.balance,
          gas_fee: walletState.gasFeeEstimate,
          treasury_address: treasuryAddress,
          status: 'pending',
        })
        .select('id')
        .single()

      if (insertError) {
        if (insertError.code === '23505') {
          throw new Error('A sweep operation is already in progress for this address.')
        }
        throw new Error(`Failed to create sweep log: ${insertError.message}`)
      }
      if (!insertData?.id) {
        throw new Error('Failed to retrieve sweep log ID.')
      }
      sweepLogId = insertData.id
    } catch (err) {
      return {
        success: false,
        amount: walletState.balance,
        gasFee: walletState.gasFeeEstimate,
        treasuryAddress,
        error: err instanceof Error ? err.message : 'Locking failed.',
      }
    }

    // Declare private keys outside the try-catch block for guaranteed wiped cleanup
    let derivedPrivateKey: Uint8Array | null = null

    try {
      if (network === 'trc20') {
        // Tron Sweep Execution
        derivedPrivateKey = deriveTronPrivateKey(derivationIndex)

        // 1. Construct parameter data
        const apiKey = process.env.TRONGRID_API_KEY
        const receiverHex = Buffer.from(bs58.decode(treasuryAddress).slice(1, 21)).toString('hex')
        
        // Tron USDT has 6 decimals
        const amountRaw = BigInt(Math.floor(walletState.balance * 1_000_000))
        const parameter = receiverHex.padStart(64, '0') + amountRaw.toString(16).padStart(64, '0')

        // 2. Trigger smart contract (unsigned transaction)
        const triggerResponse = await fetch(`${TRONGRID_BASE_URL}/wallet/triggersmartcontract`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}),
          },
          body: JSON.stringify({
            owner_address: walletAddress,
            contract_address: TRON_USDT_CONTRACT,
            function_selector: 'transfer(address,uint256)',
            parameter,
            fee_limit: 100000000, // 100 TRX limit
            visible: true,
          }),
        })

        if (!triggerResponse.ok) {
          throw new Error(`TronGrid transaction building failed: ${triggerResponse.status}`)
        }

        const triggerData = (await triggerResponse.json()) as {
          result?: { result: boolean; message?: string }
          transaction?: {
            txID: string
            raw_data: unknown
            raw_data_hex: string
          }
        }

        if (!triggerData.result?.result || !triggerData.transaction) {
          throw new Error(triggerData.result?.message || 'Failed to construct Tron transfer transaction.')
        }

        const { txID } = triggerData.transaction

        // 3. Securely sign the txID
        const hashBytes = Buffer.from(txID, 'hex')
        const signature = secp256k1.sign(hashBytes, derivedPrivateKey)
        const rHex = signature.r.toString(16).padStart(64, '0')
        const sHex = signature.s.toString(16).padStart(64, '0')
        const v = signature.recovery + 27
        const vHex = v.toString(16).padStart(2, '0')
        const signatureHex = rHex + sHex + vHex

        // Wipe derived private key IMMEDIATELY after signing
        derivedPrivateKey.fill(0)
        derivedPrivateKey = null // clear reference

        // 4. Broadcast the signed transaction
        const broadcastResponse = await fetch(`${TRONGRID_BASE_URL}/wallet/broadcasttransaction`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}),
          },
          body: JSON.stringify({
            ...triggerData.transaction,
            signature: [signatureHex],
          }),
        })

        if (!broadcastResponse.ok) {
          throw new Error(`TronGrid broadcast HTTP request failed: ${broadcastResponse.status}`)
        }

        const broadcastData = (await broadcastResponse.json()) as {
          result?: boolean
          txid?: string
          message?: string
        }

        if (!broadcastData.result || !broadcastData.txid) {
          throw new Error(broadcastData.message || 'Failed to broadcast signed Tron transaction.')
        }

        const txHash = broadcastData.txid

        // 5. Poll TronGrid for receipt confirmation
        let confirmed = false
        const maxAttempts = 15
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const pollResponse = await fetch(`${TRONGRID_BASE_URL}/wallet/gettransactionbyid`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}),
            },
            body: JSON.stringify({ value: txHash }),
          })

          if (pollResponse.ok) {
            const pollData = (await pollResponse.json()) as {
              id?: string
              ret?: Array<{ contractRet?: string }>
            }
            if (pollData.id === txHash) {
              const contractRet = pollData.ret?.[0]?.contractRet
              if (contractRet === 'SUCCESS') {
                confirmed = true
                break
              } else if (contractRet && contractRet !== 'SUCCESS') {
                throw new Error(`Tron transaction failed on-chain with status: ${contractRet}`)
              }
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 3000))
        }

        if (!confirmed) {
          throw new Error('Tron sweep transaction did not confirm in time. Please check blockchain explorer.')
        }

        // 6. Record success
        await adminSupabase
          .from('treasury_sweeps')
          .update({
            status: 'completed',
            tx_hash: txHash,
          })
          .eq('id', sweepLogId)

        return {
          success: true,
          txHash,
          amount: walletState.balance,
          gasFee: walletState.gasFeeEstimate,
          treasuryAddress,
        }

      } else if (network === 'sol') {
        // Solana Sweep Execution
        const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'
        const mintStr = process.env.SOLANA_USDT_MINT || 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'

        const { Connection, PublicKey, Keypair, Transaction, sendAndConfirmTransaction } = await import('@solana/web3.js')
        const { getAssociatedTokenAddressSync, createTransferInstruction, createAssociatedTokenAccountInstruction, getAccount } = await import('@solana/spl-token')

        const connection = new Connection(rpcUrl, 'confirmed')

        // 1. Setup signing account
        const { secretKey } = deriveSolanaKeypair(derivationIndex)
        const fromKeypair = Keypair.fromSecretKey(secretKey)

        // Wipe secretKey buffer as soon as Keypair is initialized (proactive cleanup)
        secretKey.fill(0)

        const fromAddress = fromKeypair.publicKey
        const toAddress = new PublicKey(treasuryAddress)
        const mint = new PublicKey(mintStr)

        // 2. Get ATAs
        const fromAta = getAssociatedTokenAddressSync(mint, fromAddress)
        const toAta = getAssociatedTokenAddressSync(mint, toAddress)

        // 3. Check if sender ATA has balance
        let balanceRaw = BigInt(0)
        try {
          const fromAtaInfo = await getAccount(connection, fromAta)
          balanceRaw = fromAtaInfo.amount
        } catch (e: any) {
          throw new Error('Associated token account does not exist or has no funds.')
        }

        if (balanceRaw === BigInt(0)) {
          throw new Error('This sub-wallet has 0 balance to sweep.')
        }

        // 4. Check if receiver ATA exists
        let toAtaExists = false
        try {
          await getAccount(connection, toAta)
          toAtaExists = true
        } catch (e: any) {
          toAtaExists = false
        }

        // 5. Build transaction
        const transaction = new Transaction()
        if (!toAtaExists) {
          transaction.add(
            createAssociatedTokenAccountInstruction(
              fromAddress, // payer
              toAta, // associated token account address to be created
              toAddress, // owner of the new associated token account
              mint // mint
            )
          )
        }

        transaction.add(
          createTransferInstruction(
            fromAta,
            toAta,
            fromAddress,
            balanceRaw
          )
        )

        // 6. Sign and send transaction
        const latestBlockhash = await connection.getLatestBlockhash('confirmed')
        transaction.recentBlockhash = latestBlockhash.blockhash
        transaction.feePayer = fromAddress

        const txHash = await sendAndConfirmTransaction(
          connection,
          transaction,
          [fromKeypair],
          { commitment: 'confirmed', preflightCommitment: 'confirmed' }
        )

        // 7. Record success
        await adminSupabase
          .from('treasury_sweeps')
          .update({
            status: 'completed',
            tx_hash: txHash,
          })
          .eq('id', sweepLogId)

        const uiAmount = Number(balanceRaw) / Math.pow(10, 6)

        return {
          success: true,
          txHash,
          amount: uiAmount,
          gasFee: walletState.gasFeeEstimate,
          treasuryAddress,
        }

      } else {
        // EVM Sweep Execution (BEP20 / ERC20 / Base)
        const { chain, rpcUrl, tokenContract, decimals } = getEvmChainConfig(network)
        derivedPrivateKey = deriveEvmPrivateKey(derivationIndex)

        const publicClient = createPublicClient({
          chain,
          transport: http(rpcUrl),
        })

        // 1. Get raw balance
        const balanceRaw = await publicClient.readContract({
          address: tokenContract as `0x${string}`,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [walletAddress as `0x${string}`],
        })

        // 2. Setup signing account
        const privateKeyHex = `0x${Buffer.from(derivedPrivateKey).toString('hex')}` as `0x${string}`
        const account = privateKeyToAccount(privateKeyHex)
        const walletClient = createWalletClient({
          account,
          chain,
          transport: http(rpcUrl),
        })

        // 3. Write contract transfer
        const txHash = await walletClient.writeContract({
          address: tokenContract as `0x${string}`,
          abi: erc20Abi,
          functionName: 'transfer',
          args: [treasuryAddress as `0x${string}`, balanceRaw],
        })

        // Wipe derived private key IMMEDIATELY after signing
        derivedPrivateKey.fill(0)
        derivedPrivateKey = null

        // 4. Await transaction receipt
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: txHash,
          confirmations: 1,
          timeout: 45_000,
        })

        if (receipt.status !== 'success') {
          throw new Error('EVM transaction failed on-chain.')
        }

        // 5. Record success
        await adminSupabase
          .from('treasury_sweeps')
          .update({
            status: 'completed',
            tx_hash: txHash,
          })
          .eq('id', sweepLogId)

        return {
          success: true,
          txHash,
          amount: walletState.balance,
          gasFee: walletState.gasFeeEstimate,
          treasuryAddress,
        }
      }
    } catch (err) {
      // Guaranteed cleanup on error
      if (derivedPrivateKey) {
        derivedPrivateKey.fill(0)
      }

      const errorMessage = err instanceof Error ? err.message : 'Execution failed.'
      
      // Update DB sweep log status to 'failed'
      await adminSupabase
        .from('treasury_sweeps')
        .update({
          status: 'failed',
          error_message: errorMessage,
        })
        .eq('id', sweepLogId)

      return {
        success: false,
        amount: walletState.balance,
        gasFee: walletState.gasFeeEstimate,
        treasuryAddress,
        error: errorMessage,
      }
    }
  }
}
