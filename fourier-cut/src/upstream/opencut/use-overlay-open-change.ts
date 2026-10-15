import { useCallback } from "react";

// OpenCut's overlay callback, without its editor/keybinding store dependency.
// The Fourier shortcut dispatcher checks open Radix dialogs/menus directly.
export function useOverlayOpenChange({ onOpenChange }: {
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  return useCallback((open: boolean) => onOpenChange?.(open), [onOpenChange]);
}
