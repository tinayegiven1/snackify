import 'package:flutter/material.dart';

import '../../core/formatting/dates.dart';
import '../../core/network/api_client.dart';
import '../../shared/widgets/message_view.dart';
import '../orders/presentation/order_detail_screen.dart';
import '../orders/presentation/order_services.dart';
import '../products/domain/product.dart';
import '../products/presentation/product_picker.dart';
import 'pamusika_models.dart';

/// Orders from Pamusika's businesses (Head Office): the product names still to match to
/// Snackify products, the orders waiting for them, and bills Pamusika has not accepted yet.
/// Matched orders appear among the Orders as submitted orders from the business.
class PamusikaScreen extends StatefulWidget {
  const PamusikaScreen({super.key, required this.services});

  final OrderServices services;

  @override
  State<PamusikaScreen> createState() => _PamusikaScreenState();
}

class _PamusikaScreenState extends State<PamusikaScreen> {
  PamusikaStatus? _status;
  String? _loadError;
  String? _error;
  String? _note;
  bool _busy = false;

  OrderServices get _services => widget.services;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _loadError = null);
    try {
      final status = await _services.orders.pamusika.status();
      if (mounted) setState(() => _status = status);
    } on ApiException catch (error) {
      if (mounted) setState(() => _loadError = error.message);
    }
  }

  Future<void> _run(
    Future<({PamusikaStatus status, List<String> ordersCreated})> Function() action,
    String Function(List<String> created) done,
  ) async {
    setState(() {
      _busy = true;
      _error = null;
      _note = null;
    });
    try {
      final result = await action();
      if (!mounted) return;
      setState(() {
        _status = result.status;
        _note = done(result.ordersCreated);
      });
    } on ApiException catch (error) {
      if (mounted) setState(() => _error = error.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  static String _created(List<String> numbers) => numbers.isEmpty
      ? ''
      : ' New order${numbers.length == 1 ? '' : 's'} ${numbers.join(', ')} '
            'now wait${numbers.length == 1 ? 's' : ''} for review in Orders.';

  Future<void> _sync() => _run(
    _services.orders.pamusika.sync,
    (created) => 'Checked Pamusika for new orders.${_created(created)}',
  );

  Future<void> _match(UnmatchedProduct item) async {
    final choice = await showDialog<({Product product, ProductUnit unit})>(
      context: context,
      builder: (_) => _MatchDialog(item: item, services: _services),
    );
    if (choice == null || !mounted) return;
    await _run(
      () => _services.orders.pamusika.match(
        productName: item.productName,
        unit: item.unit,
        productId: choice.product.id,
        unitId: choice.unit.id,
      ),
      (created) =>
          '"${item.productName}" is now ${choice.product.description} '
          '(${choice.unit.name.toLowerCase()}).${_created(created)}',
    );
  }

  Future<void> _openOrder(String orderId) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => OrderDetailScreen(services: _services, orderId: orderId),
      ),
    );
    if (mounted) _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Orders from Pamusika'),
        actions: [
          IconButton(
            tooltip: 'Check for new orders',
            icon: const Icon(Icons.sync),
            onPressed: _busy || _status?.configured != true ? null : _sync,
          ),
        ],
      ),
      body: SafeArea(child: _body()),
    );
  }

  Widget _body() {
    if (_loadError != null) {
      return MessageView(
        icon: Icons.cloud_off_outlined,
        title: 'Could not load Pamusika orders',
        message: _loadError!,
        action: RetryButton(onPressed: _load),
      );
    }
    final status = _status;
    if (status == null) return const Center(child: CircularProgressIndicator());
    final theme = Theme.of(context);
    final lastSync = status.lastSyncAt;
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 820),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (_busy) const LinearProgressIndicator(),
                if (!status.configured)
                  const ErrorBanner(
                    message:
                        'Pamusika is not set up on this server, so no orders are fetched and no '
                        'bills are sent.',
                  ),
                if (status.lastSyncError != null) ErrorBanner(message: status.lastSyncError!),
                if (_error != null) ErrorBanner(message: _error!),
                if (_note != null) SuccessBanner(message: _note!),
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Text(
                    status.configured
                        ? 'Snackify checks Pamusika every few minutes'
                              '${lastSync == null ? '' : ' (last ${_when(lastSync)})'}. Approved '
                              'orders are sent back to Pamusika as the business\'s bill.'
                        : 'Orders already fetched are shown below.',
                    style: theme.textTheme.bodySmall,
                  ),
                ),
                const SizedBox(height: 8),
                Text('Products to match', style: theme.textTheme.titleMedium),
                if (status.unmatched.isEmpty)
                  const ListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text('Every product Pamusika ordered is matched.'),
                  ),
                for (final item in status.unmatched)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(Icons.link_off),
                    title: Text(item.productName),
                    subtitle: Text(
                      '${item.unit.isEmpty ? 'No unit given' : 'Unit: ${item.unit}'} · '
                      '${item.orders} waiting order${item.orders == 1 ? '' : 's'}',
                    ),
                    trailing: OutlinedButton(
                      onPressed: _busy ? null : () => _match(item),
                      child: const Text('Match'),
                    ),
                  ),
                const SizedBox(height: 16),
                Text('Orders waiting for matches', style: theme.textTheme.titleMedium),
                if (status.waiting.isEmpty)
                  const ListTile(contentPadding: EdgeInsets.zero, title: Text('None.')),
                for (final order in status.waiting)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(Icons.hourglass_top),
                    title: Text('${order.businessName} · ${_when(order.orderedAt)}'),
                    subtitle: Text(
                      [
                        for (final item in order.items)
                          '${item.matched ? '' : 'To match: '}${item.label}',
                        if (order.note != null) 'Note: ${order.note}',
                      ].join('\n'),
                    ),
                  ),
                if (status.unsentBills.isNotEmpty) ...[
                  const SizedBox(height: 16),
                  Text('Bills not yet accepted by Pamusika', style: theme.textTheme.titleMedium),
                  for (final bill in status.unsentBills)
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: Icon(
                        bill.failed ? Icons.error_outline : Icons.schedule_send,
                        color: bill.failed ? theme.colorScheme.error : null,
                      ),
                      title: Text('${bill.orderNumber} · ${bill.businessName}'),
                      subtitle: Text(bill.error ?? 'Sending…'),
                      onTap: () => _openOrder(bill.orderId),
                    ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }

  String _when(DateTime at) {
    final local = at.toLocal();
    final time =
        '${local.hour.toString().padLeft(2, '0')}:${local.minute.toString().padLeft(2, '0')}';
    return '${formatApiDate(toApiDate(local))} $time';
  }
}

/// Picks the Snackify product and unit a Pamusika product name and unit mean.
class _MatchDialog extends StatefulWidget {
  const _MatchDialog({required this.item, required this.services});

  final UnmatchedProduct item;
  final OrderServices services;

  @override
  State<_MatchDialog> createState() => _MatchDialogState();
}

class _MatchDialogState extends State<_MatchDialog> {
  Product? _product;
  ProductUnit? _unit;

  Future<void> _pick() async {
    final product = await pickProduct(context, widget.services.products);
    if (product == null || !mounted) return;
    setState(() {
      _product = product;
      _unit = product.baseUnit;
    });
  }

  @override
  Widget build(BuildContext context) {
    final product = _product;
    final item = widget.item;
    return AlertDialog(
      title: const Text('Match product'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            'Pamusika orders "${item.productName}"'
            '${item.unit.isEmpty ? '' : ' by the ${item.unit}'}. Which Snackify product and unit '
            'is that? Snackify remembers it for later orders.',
          ),
          const SizedBox(height: 16),
          OutlinedButton.icon(
            onPressed: _pick,
            icon: const Icon(Icons.inventory_2_outlined),
            label: Text(
              product == null ? 'Choose product' : '${product.description} (${product.sku})',
            ),
          ),
          if (product != null) ...[
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              initialValue: _unit?.id,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'Unit', border: OutlineInputBorder()),
              items: [
                for (final unit in product.units)
                  DropdownMenuItem(value: unit.id, child: Text(unit.labelFor(product.baseUnit))),
              ],
              onChanged: (id) =>
                  setState(() => _unit = product.units.firstWhere((unit) => unit.id == id)),
            ),
          ],
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
        FilledButton(
          onPressed: product == null || _unit == null
              ? null
              : () => Navigator.pop(context, (product: product, unit: _unit!)),
          child: const Text('Match'),
        ),
      ],
    );
  }
}
