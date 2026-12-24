"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseMutationOptions, UseQueryOptions } from "@tanstack/react-query";
import {
  fetchRules,
  getRulesImportErrorMessage,
  importRulesCsv,
  type Rule,
  type RuleImportResponse,
} from "@/lib/api/rules";
import { useErrorToast } from "@/components/ui/error-toast-provider";

export const RULES_QUERY_KEY = ["rules"] as const;

/**
 * Shared query hook for listing the current fire-safety rules catalog.
 * Shares the `['rules']` cache key with the `/rules` page so admin imports
 * immediately refresh both views.
 */
export function useRulesQuery(
  options?: Omit<
    UseQueryOptions<Rule[], Error, Rule[], typeof RULES_QUERY_KEY>,
    "queryKey" | "queryFn"
  >,
) {
  return useQuery({
    queryKey: RULES_QUERY_KEY,
    queryFn: ({ signal }) => fetchRules(signal),
    ...options,
  });
}

/**
 * Mutation hook for importing rules via POST /api/v1/rules/import (raw text/csv).
 * Invalidates `['rules']` whenever at least one valid row was imported/upserted
 * (covers both full and partial imports).
 */
export function useImportRulesMutation(
  options?: UseMutationOptions<RuleImportResponse, Error, File | string>,
) {
  const queryClient = useQueryClient();
  const toast = useErrorToast();
  const { onSuccess, onError, ...restOptions } = options ?? {};

  return useMutation({
    mutationFn: (fileOrCsv: File | string) => importRulesCsv(fileOrCsv),
    onSuccess: async (result, variables, onMutateResult, context) => {
      if (result.imported > 0) {
        await queryClient.invalidateQueries({ queryKey: RULES_QUERY_KEY });
      }
      if (result.imported > 0 && result.failed === 0) {
        const msg = `Імпортовано правил: ${result.imported}`;
        if (typeof toast.showSuccessToast === "function") {
          toast.showSuccessToast(msg);
        } else {
          toast.showToast?.(msg, "success");
        }
      }
      await onSuccess?.(result, variables, onMutateResult, context);
    },
    onError: (error, variables, onMutateResult, context) => {
      toast.showErrorToast(getRulesImportErrorMessage(error));
      onError?.(error, variables, onMutateResult, context);
    },
    ...restOptions,
  });
}
