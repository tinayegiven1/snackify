import 'package:flutter/material.dart';

import '../../../core/network/api_client.dart';
import '../../../core/theme/app_theme.dart';
import '../../../shared/widgets/message_view.dart';
import '../../../shared/widgets/ui_kit.dart';
import '../data/products_repository.dart';
import '../domain/duplicate_product.dart';

/// Products whose names look alike, in groups: the Head Office keeps some and deletes the rest.
/// A deleted product is switched off (its history stays) and the product kept in its place takes
/// over the Pamusika names it stood for.
class DuplicateProductsScreen extends StatefulWidget {
  const DuplicateProductsScreen({super.key, required this.repository});

  final ProductsRepository repository;

  @override
  State<DuplicateProductsScreen> createState() => _DuplicateProductsScreenState();
}

class _DuplicateProductsScreenState extends State<DuplicateProductsScreen> {
  bool _loading = true;
  bool _saving = false;
  String? _error;
  List<List<DuplicateProduct>> _groups = [];

  /// Products marked to delete.
  final Set<String> _delete = {};

  /// Per group (by its first product's id): the kept product that replaces the deleted ones.
  final Map<String, String> _replacement = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final groups = await widget.repository.duplicates();
      if (!mounted) return;
      setState(() {
        _groups = groups;
        _delete.clear();
        _replacement.clear();
        _loading = false;
      });
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.message;
        _loading = false;
      });
    }
  }

  List<DuplicateProduct> _kept(List<DuplicateProduct> group) =>
      group.where((product) => !_delete.contains(product.id)).toList();

  /// The kept product that takes the deleted ones' place: the one chosen, else the first kept
  /// product that was not added from Pamusika.
  DuplicateProduct? _replacementFor(List<DuplicateProduct> group) {
    final kept = _kept(group);
    if (kept.isEmpty) return null;
    final chosen = _replacement[group.first.id];
    for (final product in kept) {
      if (product.id == chosen) return product;
    }
    return kept.firstWhere((product) => !product.fromPamusika, orElse: () => kept.first);
  }

  bool get _everyGroupKeepsOne => _groups.every((group) => _kept(group).isNotEmpty);

  Future<void> _deleteSelected() async {
    final removals = <({DuplicateProduct product, DuplicateProduct keep})>[];
    for (final group in _groups) {
      final keep = _replacementFor(group);
      if (keep == null) continue;
      for (final product in group) {
        if (_delete.contains(product.id)) removals.add((product: product, keep: keep));
      }
    }
    if (removals.isEmpty) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('Delete ${removals.length} ${removals.length == 1 ? 'product' : 'products'}?'),
        content: SizedBox(
          width: 480,
          child: SingleChildScrollView(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                const Text(
                  'They are switched off: no longer offered for new orders, stock or sales. '
                  'Their past orders stay as they are. Pamusika orders for them will use the '
                  'product kept instead.',
                ),
                const SizedBox(height: 12),
                for (final removal in removals)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Text(
                      '• ${removal.product.description} (${removal.product.sku}) '
                      '→ kept: ${removal.keep.description}',
                    ),
                  ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() => _saving = true);
    try {
      final removed = await widget.repository.removeDuplicates({
        for (final removal in removals) removal.product.id: removal.keep.id,
      });
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Deleted $removed ${removed == 1 ? 'product' : 'products'}.')),
      );
      setState(() => _saving = false);
      await _load();
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final count = _delete.length;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Duplicate products'),
        actions: [
          IconButton(
            tooltip: 'Check again',
            icon: const Icon(Icons.refresh),
            onPressed: _loading || _saving ? null : _load,
          ),
        ],
      ),
      body: _buildBody(),
      bottomNavigationBar: _groups.isEmpty
          ? null
          : SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (!_everyGroupKeepsOne)
                      const Padding(
                        padding: EdgeInsets.only(bottom: 8),
                        child: Text(
                          'Keep at least one product in each group.',
                          style: TextStyle(color: SnackifyColors.bad),
                        ),
                      ),
                    FilledButton.icon(
                      onPressed: count == 0 || _saving || !_everyGroupKeepsOne
                          ? null
                          : _deleteSelected,
                      icon: const Icon(Icons.delete_outline),
                      label: Text(
                        count == 0
                            ? 'Mark products to delete'
                            : 'Delete $count ${count == 1 ? 'product' : 'products'}',
                      ),
                    ),
                  ],
                ),
              ),
            ),
    );
  }

  Widget _buildBody() {
    if (_error != null) {
      return MessageView(
        icon: Icons.cloud_off_outlined,
        title: 'Could not look for duplicates',
        message: _error!,
        action: RetryButton(onPressed: _load),
      );
    }
    if (_loading && _groups.isEmpty) return const Center(child: CircularProgressIndicator());
    if (_groups.isEmpty) {
      return const MessageView(
        icon: Icons.check_circle_outline,
        title: 'No duplicate products',
        message: 'No two active products have names that look alike.',
      );
    }
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
      children: [
        Text(
          '${_groups.length} ${_groups.length == 1 ? 'group' : 'groups'} of products with names '
          'that look alike. Mark the ones to delete; the others are kept.',
          style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: SnackifyColors.muted),
        ),
        const SizedBox(height: 12),
        for (final group in _groups) _buildGroup(group),
      ],
    );
  }

  Widget _buildGroup(List<DuplicateProduct> group) {
    final theme = Theme.of(context);
    final kept = _kept(group);
    final deleting = group.any((product) => _delete.contains(product.id));
    final replacement = _replacementFor(group);
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Panel(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(group.first.name, style: theme.textTheme.titleMedium),
            for (final product in group) _buildProduct(product),
            if (deleting && kept.length > 1 && replacement != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: DropdownButtonFormField<String>(
                  initialValue: replacement.id,
                  isExpanded: true,
                  decoration: const InputDecoration(
                    labelText: 'Products deleted here are replaced by',
                  ),
                  items: [
                    for (final product in kept)
                      DropdownMenuItem(
                        value: product.id,
                        child: Text(
                          '${product.description} (${product.sku})',
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                  ],
                  onChanged: (id) {
                    if (id != null) setState(() => _replacement[group.first.id] = id);
                  },
                ),
              )
            else if (deleting && replacement != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  'Replaced by ${replacement.description} (${replacement.sku}).',
                  style: theme.textTheme.bodySmall?.copyWith(color: SnackifyColors.muted),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildProduct(DuplicateProduct product) {
    final theme = Theme.of(context);
    final deleting = _delete.contains(product.id);
    final hasStock = product.stockOnHand > 0;
    final facts = [
      product.sku,
      'USD ${product.defaultPrice}',
      if (product.fromPamusika) 'added from Pamusika',
      if (hasStock) '${product.stockOnHand} in stock',
      if (product.orderLines > 0)
        'in ${product.orderLines} ${product.orderLines == 1 ? 'order' : 'orders'}',
    ];
    return Padding(
      padding: const EdgeInsets.only(top: 10),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  product.description,
                  style: theme.textTheme.bodyLarge?.copyWith(
                    decoration: deleting ? TextDecoration.lineThrough : null,
                    color: deleting ? SnackifyColors.muted : null,
                  ),
                ),
                Text(
                  facts.join(' · '),
                  style: theme.textTheme.bodySmall?.copyWith(color: SnackifyColors.muted),
                ),
                if (product.pamusikaNames.isNotEmpty)
                  Text(
                    'Pamusika: ${product.pamusikaNames.join(', ')}',
                    style: theme.textTheme.bodySmall?.copyWith(color: SnackifyColors.muted),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          Tooltip(
            message: hasStock ? 'Has stock: move or write it off before deleting' : '',
            child: SegmentedButton<bool>(
              showSelectedIcon: false,
              segments: [
                const ButtonSegment(value: false, label: Text('Keep')),
                ButtonSegment(value: true, label: const Text('Delete'), enabled: !hasStock),
              ],
              selected: {deleting},
              onSelectionChanged: _saving
                  ? null
                  : (selection) => setState(() {
                      if (selection.first) {
                        _delete.add(product.id);
                      } else {
                        _delete.remove(product.id);
                      }
                    }),
            ),
          ),
        ],
      ),
    );
  }
}
