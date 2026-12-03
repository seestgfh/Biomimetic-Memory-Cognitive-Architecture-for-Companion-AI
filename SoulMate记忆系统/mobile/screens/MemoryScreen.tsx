import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ScrollView,
  TextInput,
  Alert,
  RefreshControl,
} from "react-native";
import { ScreenHeader } from "../components/ScreenHeader";
import { api } from "../api";

type Props = { onBack: () => void };

const KIND_LABEL: Record<string, string> = {
  semantic: "语义",
  episodic: "情景",
  flashbulb: "闪光灯",
  procedural: "程序",
  priming: "启动",
};

const CAT_LABEL: Record<string, string> = {
  nickname: "称呼",
  preference: "偏好",
  boundary: "边界",
  plan: "计划",
  milestone: "里程碑",
  feeling: "情绪",
  habit: "习惯",
  fact: "事实",
  other: "其他",
};

export function MemoryScreen({ onBack }: Props) {
  const [memories, setMemories] = useState<any[]>([]);
  const [person, setPerson] = useState<any>(null);
  const [filter, setFilter] = useState<"all" | "stm" | "ltm" | "tentative" | "durable">("all");
  const [query, setQuery] = useState("");
  const [wrong, setWrong] = useState("");
  const [correct, setCorrect] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const store = filter === "stm" || filter === "ltm" ? filter : undefined;
      const [res, schema] = await Promise.all([
        api.listMemory(store),
        api.personMemory().catch(() => ({ schema: null })),
      ]);
      let rows = res.memories || [];
      if (filter === "tentative" || filter === "durable") {
        rows = rows.filter((m: any) => m.stage === filter);
      }
      setMemories(rows);
      setPerson(schema.schema || null);
    } catch {
      setMemories([]);
    }
  }, [filter]);

  useEffect(() => {
    load();
  }, [load]);

  const stats = useMemo(() => {
    const stm = memories.filter((m) => m.store === "stm").length;
    const ltm = memories.filter((m) => m.store === "ltm").length;
    const tent = memories.filter((m) => m.stage === "tentative").length;
    const avgR =
      memories.length === 0
        ? 0
        : memories.reduce((s, m) => s + Number(m.retention || 0), 0) / memories.length;
    return { stm, ltm, tent, avgR };
  }, [memories]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const runRetrieve = async () => {
    if (!query.trim()) return;
    try {
      const res: any = await api.retrieveMemory(query.trim());
      Alert.alert(
        "检索结果",
        (res.memories || [])
          .map(
            (m: any, i: number) =>
              `${i + 1}. [${m.status}/${m.category || "?"}] ${m.gist || m.content}\n   R=${Number(m.retention).toFixed(2)} · ${m.speakHint || ""}`
          )
          .join("\n\n") || "无命中"
      );
    } catch (e: any) {
      Alert.alert("失败", e.message);
    }
  };

  const runCorrect = async () => {
    if (!wrong.trim() || !correct.trim()) return Alert.alert("请填写错误提示与正确内容");
    try {
      await api.correctMemory(wrong.trim(), correct.trim());
      setWrong("");
      setCorrect("");
      await load();
      Alert.alert("已纠正", "旧印象已覆盖并写入长期记忆");
    } catch (e: any) {
      Alert.alert("失败", e.message);
    }
  };

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={{ paddingBottom: 40 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    >
      <ScreenHeader
        title="记忆库"
        subtitle="选择性编码 · 暂存/耐久 · 遗忘曲线 · 自然回忆"
        onBack={onBack}
      />

      <View style={styles.stats}>
        <Text style={styles.statText}>
          STM {stats.stm} · LTM {stats.ltm} · 暂存 {stats.tent} · 均 R {stats.avgR.toFixed(2)}
        </Text>
      </View>

      {person ? (
        <View style={styles.person}>
          <Text style={styles.personTitle}>人物图式（LTM）</Text>
          {(
            [
              ["称呼", person.nicknames],
              ["偏好", person.preferences],
              ["边界", person.boundaries],
            ] as const
          ).map(([label, rows]) =>
            rows?.length ? (
              <Text key={label} style={styles.personLine} numberOfLines={2}>
                {label}：{rows.map((r: any) => r.gist || r.content).join(" · ")}
              </Text>
            ) : null
          )}
        </View>
      ) : null}

      <View style={styles.row}>
        {(["all", "stm", "ltm", "tentative", "durable"] as const).map((f) => (
          <Pressable
            key={f}
            style={[styles.chip, filter === f && styles.chipOn]}
            onPress={() => setFilter(f)}
          >
            <Text style={[styles.chipText, filter === f && { color: "#fff" }]}>
              {
                {
                  all: "全部",
                  stm: "短时",
                  ltm: "长期",
                  tentative: "暂存",
                  durable: "耐久",
                }[f]
              }
            </Text>
          </Pressable>
        ))}
      </View>

      <TextInput
        style={styles.input}
        value={query}
        onChangeText={setQuery}
        placeholder="线索检索（中文双字 + 主题）"
      />
      <Pressable style={styles.btn} onPress={runRetrieve}>
        <Text style={styles.btnText}>按线索检索</Text>
      </Pressable>
      <Pressable
        style={[styles.btn, styles.alt]}
        onPress={async () => {
          await api.consolidateMemory().catch(() => undefined);
          await load();
          Alert.alert("巩固完成", "耐久记忆已桥接 LTM，过期暂存已清理");
        }}
      >
        <Text style={styles.btnText}>巩固 + 清理暂存</Text>
      </Pressable>

      <Text style={styles.label}>纠正记忆</Text>
      <TextInput style={styles.input} value={wrong} onChangeText={setWrong} placeholder="旧记忆线索" />
      <TextInput style={styles.input} value={correct} onChangeText={setCorrect} placeholder="正确内容" />
      <Pressable style={styles.btn} onPress={runCorrect}>
        <Text style={styles.btnText}>覆盖纠正</Text>
      </Pressable>

      <Text style={styles.label}>痕迹列表</Text>
      {memories.length === 0 ? (
        <Text style={styles.empty}>还没有记忆。去聊天几句后回来看看。</Text>
      ) : (
        memories.map((m) => (
          <View key={m.id} style={styles.card}>
            <Text style={styles.meta}>
              {KIND_LABEL[m.kind] || m.kind} · {CAT_LABEL[m.category] || m.category || "其他"} ·{" "}
              {m.store?.toUpperCase()} · {m.stage === "durable" ? "耐久" : "暂存"}
              {m.rememberFlag ? " · 必记" : ""}
              {m.consolidated ? " · 已巩固" : ""}
              {m.corrected ? " · 已纠正" : ""}
            </Text>
            <Text style={styles.content}>{m.content}</Text>
            {m.gist ? <Text style={styles.gist}>大意：{m.gist}</Text> : null}
            <Text style={styles.meta}>
              R={Number(m.retention ?? 0).toFixed(2)} · 显著 {Number(m.salience ?? 0).toFixed(2)} · 置信{" "}
              {Number(m.confidence ?? 0).toFixed(2)} · 强度 {Number(m.strength).toFixed(2)} · 稳定{" "}
              {Number(m.stability).toFixed(1)}
            </Text>
            <Text style={styles.meta}>
              效价 {Number(m.valence ?? 0).toFixed(1)} · 唤醒 {Number(m.arousal ?? 0).toFixed(1)} · 复现{" "}
              {m.mentionCount ?? 1} · 取回 {m.accessCount}
            </Text>
            {m.sourceNote ? <Text style={styles.src}>来源：{m.sourceNote}</Text> : null}
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#FFF7F9", paddingHorizontal: 16 },
  stats: {
    backgroundColor: "#fff",
    borderRadius: 12,
    padding: 10,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "#F0CDD6",
  },
  statText: { color: "#6A4A52", fontSize: 12, fontWeight: "600" },
  person: {
    backgroundColor: "#FFF0F3",
    borderRadius: 12,
    padding: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "#F0CDD6",
  },
  personTitle: { fontWeight: "700", color: "#2B1A1F", marginBottom: 6 },
  personLine: { color: "#6A4A52", fontSize: 12, lineHeight: 18, marginBottom: 2 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 10 },
  chip: {
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#F0CDD6",
  },
  chipOn: { backgroundColor: "#E85A7A", borderColor: "#E85A7A" },
  chipText: { fontWeight: "700", color: "#2B1A1F", fontSize: 12 },
  input: {
    backgroundColor: "#fff",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#F0CDD6",
    padding: 12,
    marginBottom: 8,
  },
  btn: {
    backgroundColor: "#E85A7A",
    borderRadius: 12,
    padding: 12,
    alignItems: "center",
    marginBottom: 8,
  },
  alt: { backgroundColor: "#2B1A1F" },
  btnText: { color: "#fff", fontWeight: "700" },
  label: { fontWeight: "700", marginTop: 10, marginBottom: 8 },
  empty: { color: "#8A6A72" },
  card: {
    backgroundColor: "#fff",
    borderRadius: 14,
    padding: 14,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: "#F0CDD6",
  },
  meta: { color: "#9A7A82", fontSize: 12 },
  content: { color: "#2B1A1F", marginTop: 6, lineHeight: 20, fontWeight: "600" },
  gist: { color: "#8A6A72", marginTop: 4, fontSize: 12 },
  src: { color: "#8A6A72", marginTop: 6, fontSize: 11, fontStyle: "italic" },
});
