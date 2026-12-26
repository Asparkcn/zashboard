import { can } from '@/assembly/backend'
import { useStorage } from '@/composables/use-storage'
import { NOT_CONNECTED, PROXY_TYPE, TEST_URL } from '@/constant'
import { groupTestUrls, independentLatencyTest, speedtestUrl } from '@/store/settings'
import type { Proxy, ProxyProvider } from '@/types'
import { last } from 'lodash'
import { computed, effectScope, ref, toValue, type ComputedRef, type MaybeRefOrGetter } from 'vue'

export const proxyGroupList = ref<string[]>([])
export const proxyMap = ref<Record<string, Proxy>>({})
export const IPv6Map = useStorage<Record<string, boolean>>('cache/ipv6-map', {})
export const proxyProviederList = ref<ProxyProvider[]>([])

export type LatencyMap = Map<string, number>

export const speedtestUrlWithDefault = computed(() => {
  return speedtestUrl.value || TEST_URL
})

export const getTestUrl = (groupName?: string) => {
  if (!groupName || !independentLatencyTest.value) {
    return speedtestUrlWithDefault.value
  }

  const groupTestUrl = groupTestUrls.value.find((item) => item.name === groupName)

  if (groupTestUrl) {
    return groupTestUrl.url
  }

  const proxyNode =
    proxyMap.value[groupName] || proxyProviederList.value.find((p) => p.name === groupName)

  return proxyNode?.testUrl || speedtestUrlWithDefault.value
}

export const getLatencyFromHistory = (history?: Proxy['history']) => {
  return last(history)?.delay ?? NOT_CONNECTED
}

const DEFAULT_TEST_URL_BUCKET = ''

type LatencyBucketState = {
  latencies: LatencyMap
  failed: Set<string>
}

const latencyStateCache = new Map<string, ComputedRef<LatencyBucketState>>()

type LocalLatencyRecord = {
  entry: Proxy['history'][number]
  baselineStamp: string
  protectZeroOverwrite: boolean
}

const backendHistoryStamps = new Map<string, string>()
const localLatencyRecords = new Map<string, LocalLatencyRecord>()
let activeLatencyTestCount = 0

const getLatencyRecordKey = (proxyName: string, bucket = DEFAULT_TEST_URL_BUCKET) =>
  `${proxyName}\0${bucket}`

const getHistoryStamp = (history?: Proxy['history']) => {
  const item = last(history)

  return item ? `${item.time}|${item.delay}` : ''
}

export const beginLatencyTestBatch = () => {
  activeLatencyTestCount++
}

export const endLatencyTestBatch = () => {
  activeLatencyTestCount = Math.max(0, activeLatencyTestCount - 1)
}

export const resetLocalLatencyRecords = () => {
  backendHistoryStamps.clear()
  localLatencyRecords.clear()
  activeLatencyTestCount = 0
}

const readHistory = (proxyName: string, testUrl: string) => {
  const proxyNode = proxyMap.value[proxyName]

  if (testUrl !== DEFAULT_TEST_URL_BUCKET) {
    if (!proxyNode) {
      return undefined
    }

    if (proxyNode.extra) {
      const directHistory = proxyNode.extra[testUrl]?.history

      if (directHistory?.length) {
        return directHistory
      }

      const nowNode = proxyMap.value[getNowProxyNodeName(proxyName)]

      return nowNode?.extra?.[testUrl]?.history
    }
  }

  return proxyMap.value[getNowProxyNodeName(proxyName)]?.history
}

const latencyScope = effectScope(true)

const getLatencyState = (testUrl: string) => {
  let state = latencyStateCache.get(testUrl)

  if (!state) {
    state = latencyScope.run(() =>
      computed<LatencyBucketState>(() => {
        const latencies: LatencyMap = new Map()
        const failed = new Set<string>()

        for (const name of Object.keys(proxyMap.value)) {
          const history = readHistory(name, testUrl)
          const delay = getLatencyFromHistory(history)

          latencies.set(name, delay)

          if (delay === NOT_CONNECTED && history?.length && isLatencyTestable(name)) {
            failed.add(name)
          }
        }

        return { latencies, failed }
      }),
    )!
    latencyStateCache.set(testUrl, state)
  }

  return state
}

const getTestUrlBucket = (groupName?: string) => {
  if (groupName && independentLatencyTest.value && can('independentLatency')) {
    return getTestUrl(groupName)
  }

  return DEFAULT_TEST_URL_BUCKET
}

export const latencyMapOf = (groupName?: MaybeRefOrGetter<string | undefined>) =>
  computed(() => getLatencyState(getTestUrlBucket(toValue(groupName))).value.latencies)

export const getLatencyByName = (proxyName: string, groupName?: string) => {
  return (
    getLatencyState(getTestUrlBucket(groupName)).value.latencies.get(proxyName) ?? NOT_CONNECTED
  )
}

export const isLatencyFailedByName = (proxyName: string, groupName?: string) => {
  return getLatencyState(getTestUrlBucket(groupName)).value.failed.has(proxyName)
}

export const getHistoryByName = (proxyName: string, groupName?: string) => {
  if (groupName && independentLatencyTest.value && can('independentLatency')) {
    const proxyNode = proxyMap.value[proxyName]
    const url = getTestUrl(groupName)

    if (!proxyNode) {
      return []
    }

    if (!proxyNode?.extra) {
      const nowNode = proxyMap.value[getNowProxyNodeName(proxyName)]

      if (!nowNode) {
        return []
      }

      nowNode.history ??= []
      return nowNode.history
    }

    if (!proxyNode.extra?.[url]) {
      proxyNode.extra[url] = {
        history: [],
        alive: true,
      }
    }

    proxyNode.extra[url].history ??= []
    return proxyNode.extra[url].history
  }

  const nowNode = proxyMap.value[getNowProxyNodeName(proxyName)]

  if (!nowNode) {
    return []
  }

  nowNode.history ??= []
  return nowNode.history
}

export const recordLocalLatency = (proxyName: string, delay: number, groupName?: string) => {
  const useExtraBucket = Boolean(
    groupName &&
    independentLatencyTest.value &&
    can('independentLatency') &&
    proxyMap.value[proxyName]?.extra,
  )
  const targetName = useExtraBucket ? proxyName : getNowProxyNodeName(proxyName)

  if (!targetName) {
    return
  }

  const bucket = useExtraBucket ? getTestUrl(groupName) : DEFAULT_TEST_URL_BUCKET
  const entry = {
    time: new Date().toISOString(),
    delay,
  }
  const history = getHistoryByName(proxyName, groupName)

  history.push(entry)

  const key = getLatencyRecordKey(targetName, bucket)

  localLatencyRecords.set(key, {
    entry,
    baselineStamp: backendHistoryStamps.get(key) ?? '',
    protectZeroOverwrite: delay > NOT_CONNECTED,
  })
}

const shouldPreserveLocalRecord = (
  record: LocalLatencyRecord,
  rawStamp: string,
  rawHistory?: Proxy['history'],
) => {
  if (rawStamp === record.baselineStamp) {
    if (activeLatencyTestCount === 0) {
      record.protectZeroOverwrite = false
    }
    return true
  }

  if (record.entry.delay === NOT_CONNECTED && !rawHistory?.length) {
    record.baselineStamp = rawStamp
    return true
  }

  const rawDelay = getLatencyFromHistory(rawHistory)
  const shouldProtectZero = activeLatencyTestCount > 0 || record.protectZeroOverwrite

  if (activeLatencyTestCount === 0) {
    record.protectZeroOverwrite = false
  }

  if (record.entry.delay > NOT_CONNECTED && rawDelay === NOT_CONNECTED && shouldProtectZero) {
    record.baselineStamp = rawStamp
    return true
  }

  return false
}

export const syncFetchedProxyHistory = (nextProxyMap: Record<string, Proxy>) => {
  for (const [name, proxy] of Object.entries(nextProxyMap)) {
    proxy.history ??= []

    const defaultKey = getLatencyRecordKey(name)
    const rawDefaultStamp = getHistoryStamp(proxy.history)

    backendHistoryStamps.set(defaultKey, rawDefaultStamp)

    const defaultRecord = localLatencyRecords.get(defaultKey)

    if (defaultRecord) {
      if (shouldPreserveLocalRecord(defaultRecord, rawDefaultStamp, proxy.history)) {
        proxy.history = [...proxy.history, defaultRecord.entry]
      } else {
        localLatencyRecords.delete(defaultKey)
      }
    }

    if (proxy.extra) {
      for (const [url, extraState] of Object.entries(proxy.extra)) {
        backendHistoryStamps.set(
          getLatencyRecordKey(name, url),
          getHistoryStamp(extraState?.history),
        )
      }
    }
  }

  for (const [key, record] of localLatencyRecords.entries()) {
    const separatorIndex = key.indexOf('\0')
    const bucket = key.slice(separatorIndex + 1)

    if (bucket === DEFAULT_TEST_URL_BUCKET) {
      continue
    }

    const targetName = key.slice(0, separatorIndex)
    const proxy = nextProxyMap[targetName]

    if (!proxy) {
      continue
    }

    const rawExtraHistory = proxy.extra?.[bucket]?.history
    const rawExtraStamp = getHistoryStamp(rawExtraHistory)

    backendHistoryStamps.set(key, rawExtraStamp)

    if (shouldPreserveLocalRecord(record, rawExtraStamp, rawExtraHistory)) {
      proxy.extra ??= {}
      proxy.extra[bucket] = {
        ...proxy.extra[bucket],
        alive: record.entry.delay > NOT_CONNECTED,
        history: [...(rawExtraHistory ?? []), record.entry],
      }
    } else {
      localLatencyRecords.delete(key)
    }
  }
}

export const getIPv6ByName = (proxyName: string) => {
  return IPv6Map.value[getNowProxyNodeName(proxyName)]
}

export const getNowProxyNodeName = (name: string) => {
  let node = proxyMap.value[name]

  if (!name || !node) {
    return name
  }

  while (node.now && node.now !== node.name) {
    const nextNode = proxyMap.value[node.now]

    if (!nextNode) {
      return node.name
    }

    node = nextNode
  }

  return node.name
}

export const getProxyGroupChains = (name: string) => {
  let proxyNode = proxyMap.value[name]

  if (!proxyNode) {
    return []
  }

  const result = [name]

  while (
    proxyNode.now &&
    proxyNode.now !== proxyNode.name &&
    proxyGroupList.value.includes(proxyNode.now)
  ) {
    result.push(proxyNode.now)
    proxyNode = proxyMap.value[proxyNode.now]
  }
  return result
}

export const hasSmartGroup = computed(() => {
  return Object.values(proxyMap.value).some(
    (proxy) => proxy.type.toLowerCase() === PROXY_TYPE.Smart,
  )
})

const untestableProxyTypes = new Set([PROXY_TYPE.Reject, PROXY_TYPE.RejectDrop, PROXY_TYPE.Block])

export const isLatencyTestable = (name: string) => {
  const type = proxyMap.value[name]?.type.toLowerCase() as PROXY_TYPE | undefined

  return !type || !untestableProxyTypes.has(type)
}

export const getProviderNameByProxy = (proxyName: string) => {
  const proxyNode = proxyMap.value[proxyName]

  if (proxyNode) {
    const hinted = proxyNode['provider-name']

    if (!hinted) {
      return ''
    }

    return proxyProviederList.value.some((provider) => provider.name === hinted) ? hinted : ''
  }

  return (
    proxyProviederList.value.find((provider) =>
      provider.proxies.some((proxy) => proxy.name === proxyName),
    )?.name ?? ''
  )
}
