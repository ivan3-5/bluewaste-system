import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/theme/app_colors.dart";
import "auth_controller.dart";

class ChangePasswordScreen extends ConsumerStatefulWidget {
  const ChangePasswordScreen({super.key});

  @override
  ConsumerState<ChangePasswordScreen> createState() => _ChangePasswordScreenState();
}

class _ChangePasswordScreenState extends ConsumerState<ChangePasswordScreen> {
  final _formKey = GlobalKey<FormState>();
  final _temporaryPassword = TextEditingController();
  final _newPassword = TextEditingController();
  final _confirmPassword = TextEditingController();
  bool _busy = false;
  String? _error;
  bool _obscure = true;

  @override
  void dispose() {
    _temporaryPassword.dispose();
    _newPassword.dispose();
    _confirmPassword.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (!_formKey.currentState!.validate()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref.read(authControllerProvider.notifier).changePassword(
            currentPassword: _temporaryPassword.text,
            newPassword: _newPassword.text,
          );
    } catch (error) {
      if (mounted) {
        setState(() => _error = error.toString().replaceFirst("Exception: ", ""));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFF4F8FC),
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 460),
              child: Card(
                elevation: 2,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Form(
                    key: _formKey,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Center(child: Image.asset("assets/images/logo-final.png", width: 72, height: 72)),
                        const SizedBox(height: 12),
                        const Text("BlueWaste System", textAlign: TextAlign.center, style: TextStyle(color: AppColors.primary, fontWeight: FontWeight.w800, letterSpacing: 1.1)),
                        const SizedBox(height: 22),
                        const Text("Choose your password", textAlign: TextAlign.center, style: TextStyle(fontSize: 23, fontWeight: FontWeight.w800, color: AppColors.foreground)),
                        const SizedBox(height: 8),
                        const Text("Your administrator provided a temporary password. Set a private password to activate full account access.", textAlign: TextAlign.center, style: TextStyle(height: 1.5, color: AppColors.mutedForeground)),
                        const SizedBox(height: 24),
                        TextFormField(
                          controller: _temporaryPassword,
                          obscureText: _obscure,
                          decoration: InputDecoration(labelText: "Temporary password", suffixIcon: IconButton(onPressed: () => setState(() => _obscure = !_obscure), icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined))),
                          validator: (value) => (value == null || value.isEmpty) ? "Enter your temporary password" : null,
                        ),
                        const SizedBox(height: 14),
                        TextFormField(
                          controller: _newPassword,
                          obscureText: _obscure,
                          decoration: const InputDecoration(labelText: "New password", helperText: "Use at least 8 characters."),
                          validator: (value) => (value == null || value.length < 8) ? "Use at least 8 characters" : null,
                        ),
                        const SizedBox(height: 14),
                        TextFormField(
                          controller: _confirmPassword,
                          obscureText: _obscure,
                          decoration: const InputDecoration(labelText: "Confirm new password"),
                          validator: (value) => value != _newPassword.text ? "Passwords do not match" : null,
                        ),
                        if (_error != null) ...[
                          const SizedBox(height: 12),
                          Text(_error!, style: const TextStyle(color: AppColors.destructive)),
                        ],
                        const SizedBox(height: 22),
                        FilledButton(
                          onPressed: _busy ? null : _submit,
                          style: FilledButton.styleFrom(backgroundColor: AppColors.primary, padding: const EdgeInsets.symmetric(vertical: 14)),
                          child: _busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white)) : const Text("Change password and continue"),
                        ),
                        const SizedBox(height: 12),
                        TextButton(onPressed: _busy ? null : () => ref.read(authControllerProvider.notifier).logout(), child: const Text("Sign out")),
                      ],
                    ),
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
