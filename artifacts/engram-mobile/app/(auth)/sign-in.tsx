import { useSignIn, useSSO } from "@clerk/expo";
import * as AuthSession from "expo-auth-session";
import * as WebBrowser from "expo-web-browser";
import { Link, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { useColors } from "@/hooks/useColors";
import { isRtlLanguage } from "@/lib/layout-direction";

WebBrowser.maybeCompleteAuthSession();

export default function SignInScreen() {
  const { t, i18n } = useTranslation("mobile");
  const rtl = isRtlLanguage(i18n.resolvedLanguage ?? i18n.language);
  const { signIn, errors, fetchStatus } = useSignIn();
  const { startSSOFlow } = useSSO();
  const router = useRouter();
  const colors = useColors();
  const [emailAddress, setEmailAddress] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const busy = fetchStatus === "fetching";
  const rtlText = rtl && styles.rtlText;

  useEffect(() => {
    if (Platform.OS !== "android") return;
    void WebBrowser.warmUpAsync();
    return () => void WebBrowser.coolDownAsync();
  }, []);

  const finish = useCallback(async () => {
    await signIn.finalize({ navigate: () => router.replace("/") });
  }, [router, signIn]);

  const submit = useCallback(async () => {
    setMessage(null);
    const { error } = await signIn.password({ emailAddress, password });
    if (error) return;
    if (signIn.status === "complete") {
      await finish();
    } else {
      setMessage(t("auth.signIn.needsVerification"));
    }
  }, [emailAddress, finish, password, signIn, t]);

  const google = useCallback(async () => {
    setMessage(null);
    try {
      const { createdSessionId, setActive } = await startSSOFlow({
        strategy: "oauth_google",
        redirectUrl: AuthSession.makeRedirectUri(),
      });
      if (createdSessionId && setActive) {
        await setActive({
          session: createdSessionId,
          navigate: () => router.replace("/"),
        });
      }
    } catch {
      setMessage(t("auth.signIn.googleFailed"));
    }
  }, [router, startSSOFlow, t]);

  const error =
    errors?.fields.identifier?.message ??
    errors?.fields.password?.message ??
    message;
  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.card,
          { backgroundColor: colors.card, borderColor: colors.border },
        ]}
      >
        <Text style={[styles.mark, { color: colors.primary }]}>ENGRAM</Text>
        <Text
          style={[styles.title, rtlText, { color: colors.foreground }]}
        >
          {t("auth.signIn.title")}
        </Text>
        <Text
          style={[styles.subtitle, rtlText, { color: colors.mutedForeground }]}
        >
          {t("auth.signIn.subtitle")}
        </Text>
        <Text
          style={[
            styles.label,
            rtlText,
            { color: colors.secondaryForeground },
          ]}
        >
          {t("auth.emailLabel")}
        </Text>
        <TextInput
          style={[
            styles.input,
            { color: colors.foreground, borderColor: colors.input },
          ]}
          value={emailAddress}
          onChangeText={setEmailAddress}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          placeholder={t("auth.emailPlaceholder")}
          placeholderTextColor={colors.mutedForeground}
        />
        <Text
          style={[
            styles.label,
            rtlText,
            { color: colors.secondaryForeground },
          ]}
        >
          {t("auth.passwordLabel")}
        </Text>
        <TextInput
          style={[
            styles.input,
            { color: colors.foreground, borderColor: colors.input },
          ]}
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoComplete="current-password"
          placeholder="••••••••"
          placeholderTextColor={colors.mutedForeground}
        />
        {error ? (
          <Text
            style={[styles.error, rtlText, { color: colors.destructive }]}
          >
            {error}
          </Text>
        ) : null}
        <Pressable
          testID="sign-in-submit"
          disabled={busy || !emailAddress || !password}
          onPress={() => void submit()}
          style={[
            styles.primary,
            { backgroundColor: colors.primary },
            (busy || !emailAddress || !password) && styles.disabled,
          ]}
        >
          {busy ? (
            <ActivityIndicator color={colors.primaryForeground} />
          ) : (
            <Text style={[styles.primaryText, { color: colors.primaryForeground }]}>
              {t("auth.signIn.submit")}
            </Text>
          )}
        </Pressable>
        <Pressable
          testID="google-sign-in"
          onPress={() => void google()}
          style={[styles.google, { borderColor: colors.border }]}
        >
          <Text style={[styles.googleText, { color: colors.foreground }]}>
            {t("auth.signIn.google")}
          </Text>
        </Pressable>
        <Text
          style={[styles.footer, rtlText, { color: colors.mutedForeground }]}
        >
          {t("auth.signIn.newHere")}{" "}
          <Link href="/(auth)/sign-up" style={{ color: colors.primary }}>
            {t("auth.signIn.createAccount")}
          </Link>
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: "center", padding: 24 },
  card: { borderWidth: 1, borderRadius: 16, padding: 24 },
  mark: { fontFamily: "Rajdhani_700Bold", fontSize: 22, letterSpacing: 4 },
  title: { fontFamily: "Rajdhani_700Bold", fontSize: 30, marginTop: 18 },
  subtitle: { fontSize: 15, lineHeight: 22, marginTop: 6, marginBottom: 26 },
  label: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 11,
    letterSpacing: 1,
    marginBottom: 7,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    fontSize: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 16,
    textAlign: "left",
    writingDirection: "ltr",
  },
  error: { fontSize: 13, marginTop: -6, marginBottom: 12 },
  primary: {
    alignItems: "center",
    borderRadius: 8,
    minHeight: 48,
    justifyContent: "center",
    marginTop: 4,
  },
  primaryText: {
    fontFamily: "Rajdhani_700Bold",
    fontSize: 16,
    letterSpacing: 1,
  },
  google: {
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    minHeight: 48,
    justifyContent: "center",
    marginTop: 12,
  },
  googleText: { fontFamily: "Inter_600SemiBold", fontSize: 14 },
  footer: { fontSize: 14, marginTop: 24, textAlign: "center" },
  rtlText: { writingDirection: "rtl", textAlign: "right", letterSpacing: 0 },
  disabled: { opacity: 0.55 },
});
