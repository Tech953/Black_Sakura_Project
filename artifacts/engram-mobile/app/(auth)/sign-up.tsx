import { useSignUp } from "@clerk/expo";
import { Link, useRouter } from "expo-router";
import React, { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { useColors } from "@/hooks/useColors";
import { isRtlLanguage } from "@/lib/layout-direction";

export default function SignUpScreen() {
  const { t, i18n } = useTranslation("mobile");
  const rtl = isRtlLanguage(i18n.resolvedLanguage ?? i18n.language);
  const rtlText = rtl && styles.rtlText;
  const { signUp, errors, fetchStatus } = useSignUp();
  const router = useRouter();
  const colors = useColors();
  const [emailAddress, setEmailAddress] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const verifying =
    signUp.status === "missing_requirements" &&
    signUp.unverifiedFields.includes("email_address") &&
    signUp.missingFields.length === 0;
  const busy = fetchStatus === "fetching";

  const create = useCallback(async () => {
    setMessage(null);
    const { error } = await signUp.password({ emailAddress, password });
    if (!error) await signUp.verifications.sendEmailCode();
  }, [emailAddress, password, signUp]);
  const verify = useCallback(async () => {
    setMessage(null);
    await signUp.verifications.verifyEmailCode({ code });
    if (signUp.status === "complete") {
      await signUp.finalize({ navigate: () => router.replace("/") });
    } else {
      setMessage(t("auth.signUp.verificationFailed"));
    }
  }, [code, router, signUp, t]);
  const error =
    errors?.fields.code?.message ??
    errors?.fields.emailAddress?.message ??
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
        <Text style={[styles.title, rtlText, { color: colors.foreground }]}>
          {verifying
            ? t("auth.signUp.verifyTitle")
            : t("auth.signUp.title")}
        </Text>
        <Text
          style={[styles.subtitle, rtlText, { color: colors.mutedForeground }]}
        >
          {verifying
            ? t("auth.signUp.verifySubtitle")
            : t("auth.signUp.subtitle")}
        </Text>
        {verifying ? (
          <>
            <TextInput
              style={[
                styles.input,
                { color: colors.foreground, borderColor: colors.input },
              ]}
              value={code}
              onChangeText={setCode}
              keyboardType="number-pad"
              placeholder={t("auth.signUp.codePlaceholder")}
              placeholderTextColor={colors.mutedForeground}
            />
            <Pressable
              testID="sign-up-verify"
              disabled={busy || !code}
              onPress={() => void verify()}
              style={[
                styles.primary,
                { backgroundColor: colors.primary },
                (busy || !code) && styles.disabled,
              ]}
            >
              {busy ? (
                <ActivityIndicator color={colors.primaryForeground} />
              ) : (
                <Text
                  style={[
                    styles.primaryText,
                    { color: colors.primaryForeground },
                  ]}
                >
                  {t("auth.signUp.verify")}
                </Text>
              )}
            </Pressable>
            <Pressable
              onPress={() => void signUp.verifications.sendEmailCode()}
            >
              <Text style={[styles.resend, { color: colors.primary }]}>
                {t("auth.signUp.resend")}
              </Text>
            </Pressable>
          </>
        ) : (
          <>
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
              autoComplete="new-password"
              placeholder={t("auth.signUp.passwordPlaceholder")}
              placeholderTextColor={colors.mutedForeground}
            />
            <Pressable
              testID="sign-up-submit"
              disabled={busy || !emailAddress || !password}
              onPress={() => void create()}
              style={[
                styles.primary,
                { backgroundColor: colors.primary },
                (busy || !emailAddress || !password) && styles.disabled,
              ]}
            >
              {busy ? (
                <ActivityIndicator color={colors.primaryForeground} />
              ) : (
                <Text
                  style={[
                    styles.primaryText,
                    { color: colors.primaryForeground },
                  ]}
                >
                  {t("auth.signUp.create")}
                </Text>
              )}
            </Pressable>
            <View nativeID="clerk-captcha" />
          </>
        )}
        {error ? (
          <Text style={[styles.error, rtlText, { color: colors.destructive }]}>
            {error}
          </Text>
        ) : null}
        <Text
          style={[styles.footer, rtlText, { color: colors.mutedForeground }]}
        >
          {t("auth.signUp.alreadyConnected")}{" "}
          <Link href="/(auth)/sign-in" style={{ color: colors.primary }}>
            {t("auth.signUp.signIn")}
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
  error: { fontSize: 13, marginTop: 14 },
  primary: {
    alignItems: "center",
    borderRadius: 8,
    minHeight: 48,
    justifyContent: "center",
  },
  primaryText: {
    fontFamily: "Rajdhani_700Bold",
    fontSize: 16,
    letterSpacing: 1,
  },
  footer: { fontSize: 14, marginTop: 24, textAlign: "center" },
  resend: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 14,
    marginTop: 18,
    textAlign: "center",
  },
  rtlText: { writingDirection: "rtl", textAlign: "right", letterSpacing: 0 },
  disabled: { opacity: 0.55 },
});
