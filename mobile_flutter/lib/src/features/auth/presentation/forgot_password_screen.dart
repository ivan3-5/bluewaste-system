import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/theme/app_colors.dart";
import "../../../core/theme/app_spacing.dart";
import "../data/auth_service.dart";
import "widgets/auth_components.dart";

class ForgotPasswordScreen extends ConsumerStatefulWidget {
  const ForgotPasswordScreen({super.key, this.initialEmail = ""});

  final String initialEmail;

  @override
  ConsumerState<ForgotPasswordScreen> createState() =>
      _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends ConsumerState<ForgotPasswordScreen> {
  late final TextEditingController _emailController;
  final _codeController = TextEditingController();
  final _passwordController = TextEditingController();
  final _confirmController = TextEditingController();
  bool _requested = false;
  bool _complete = false;
  bool _loading = false;
  String? _error;
  String? _message;

  @override
  void initState() {
    super.initState();
    _emailController = TextEditingController(text: widget.initialEmail);
  }

  @override
  void dispose() {
    _emailController.dispose();
    _codeController.dispose();
    _passwordController.dispose();
    _confirmController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    FocusScope.of(context).unfocus();
    setState(() {
      _loading = true;
      _error = null;
      _message = null;
    });
    try {
      final service = ref.read(authServiceProvider);
      if (!_requested) {
        await service.requestPasswordReset(email: _emailController.text.trim());
        setState(() {
          _requested = true;
          _message =
              "If an active, verified account exists for this email, a reset code has been sent.";
        });
      } else {
        if (_passwordController.text.length < 8) {
          setState(() => _error = "Use a password with at least 8 characters.");
          return;
        }
        if (_passwordController.text != _confirmController.text) {
          setState(() => _error = "The passwords do not match.");
          return;
        }
        await service.resetPassword(
          email: _emailController.text.trim(),
          code: _codeController.text.trim(),
          newPassword: _passwordController.text,
        );
        setState(() {
          _complete = true;
          _message =
              "Your password has been reset. Sign in with your new password.";
        });
      }
    } catch (error) {
      setState(() => _error = error.toString().replaceFirst("Exception: ", ""));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _resendCode() async {
    setState(() {
      _loading = true;
      _error = null;
      _message = null;
    });
    try {
      await ref
          .read(authServiceProvider)
          .requestPasswordReset(email: _emailController.text.trim());
      setState(() {
        _message =
            "If an active, verified account exists for this email, a new reset code has been sent.";
      });
    } catch (error) {
      setState(() => _error = error.toString().replaceFirst("Exception: ", ""));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppColors.background,
      appBar: AppBar(title: const Text("Password recovery")),
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(AppSpacing.lg),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 480),
              child: Card(
                elevation: 1,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(24),
                ),
                child: Padding(
                  padding: const EdgeInsets.all(AppSpacing.xl),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Icon(
                        _complete
                            ? Icons.check_circle_outline_rounded
                            : Icons.lock_reset_rounded,
                        size: 48,
                        color: AppColors.primary,
                      ),
                      const SizedBox(height: AppSpacing.md),
                      Text(
                        _complete
                            ? "Password updated"
                            : "Forgot your password?",
                        textAlign: TextAlign.center,
                        style: Theme.of(context).textTheme.headlineSmall
                            ?.copyWith(fontWeight: FontWeight.w800),
                      ),
                      const SizedBox(height: AppSpacing.sm),
                      Text(
                        _complete
                            ? "You can now sign in securely."
                            : _requested
                            ? "Enter the 6-digit code from your email and choose a new password."
                            : "Enter your registered email and we’ll send a secure reset code.",
                        textAlign: TextAlign.center,
                        style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                          color: AppColors.mutedForeground,
                          height: 1.5,
                        ),
                      ),
                      const SizedBox(height: AppSpacing.xl),
                      if (_complete) ...[
                        if (_message != null)
                          _Notice(message: _message!, success: true),
                        const SizedBox(height: AppSpacing.md),
                        PremiumButton(
                          onPressed: () => Navigator.of(context).pop(),
                          isLoading: false,
                          text: "Return to sign in",
                        ),
                      ] else ...[
                        TextField(
                          controller: _emailController,
                          enabled: !_requested && !_loading,
                          keyboardType: TextInputType.emailAddress,
                          autofillHints: const [AutofillHints.email],
                          decoration: const InputDecoration(
                            labelText: "Registered email",
                            prefixIcon: Icon(Icons.email_outlined),
                            border: OutlineInputBorder(),
                          ),
                        ),
                        if (_requested) ...[
                          const SizedBox(height: AppSpacing.md),
                          TextField(
                            controller: _codeController,
                            keyboardType: TextInputType.number,
                            maxLength: 6,
                            autofillHints: const [AutofillHints.oneTimeCode],
                            decoration: const InputDecoration(
                              labelText: "Email verification code",
                              hintText: "6-digit code",
                              prefixIcon: Icon(Icons.pin_outlined),
                              border: OutlineInputBorder(),
                              counterText: "",
                            ),
                          ),
                          const SizedBox(height: AppSpacing.md),
                          TextField(
                            controller: _passwordController,
                            obscureText: true,
                            autofillHints: const [AutofillHints.newPassword],
                            decoration: const InputDecoration(
                              labelText: "New password",
                              helperText: "At least 8 characters",
                              prefixIcon: Icon(Icons.lock_outline),
                              border: OutlineInputBorder(),
                            ),
                          ),
                          const SizedBox(height: AppSpacing.md),
                          TextField(
                            controller: _confirmController,
                            obscureText: true,
                            autofillHints: const [AutofillHints.newPassword],
                            decoration: const InputDecoration(
                              labelText: "Confirm new password",
                              prefixIcon: Icon(Icons.lock_outline),
                              border: OutlineInputBorder(),
                            ),
                          ),
                        ],
                        if (_message != null) ...[
                          const SizedBox(height: AppSpacing.md),
                          _Notice(message: _message!, success: true),
                        ],
                        if (_error != null) ...[
                          const SizedBox(height: AppSpacing.md),
                          _Notice(message: _error!, success: false),
                        ],
                        const SizedBox(height: AppSpacing.lg),
                        PremiumButton(
                          onPressed: _loading ? null : _submit,
                          isLoading: _loading,
                          text: _requested
                              ? "Reset password"
                              : "Send reset code",
                        ),
                        if (_requested) ...[
                          TextButton(
                            onPressed: _loading ? null : _resendCode,
                            child: const Text("Send a new code"),
                          ),
                          TextButton(
                            onPressed: _loading
                                ? null
                                : () => setState(() {
                                    _requested = false;
                                    _message = null;
                                    _error = null;
                                  }),
                            child: const Text("Use a different email"),
                          ),
                        ],
                      ],
                      if (!_complete)
                        TextButton(
                          onPressed: _loading
                              ? null
                              : () => Navigator.of(context).pop(),
                          child: const Text("Back to sign in"),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice({required this.message, required this.success});
  final String message;
  final bool success;

  @override
  Widget build(BuildContext context) {
    final color = success ? Colors.green.shade800 : AppColors.destructive;
    return Container(
      padding: const EdgeInsets.all(AppSpacing.md),
      decoration: BoxDecoration(
        color: color.withValues(alpha: .08),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Text(
        message,
        style: TextStyle(color: color),
        textAlign: TextAlign.center,
      ),
    );
  }
}
