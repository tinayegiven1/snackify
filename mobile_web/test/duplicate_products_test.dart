import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers/receipt_steps.dart';
import 'helpers/test_app.dart';

// The Head Office finds products that look alike, keeps some and deletes the rest.
FakeBackend backendWithDuplicates({String role = 'admin'}) => FakeBackend(role: role)
  ..addProduct('HANDY_THICK', 'Handy Andy', 'Lavender', '750', '2.00')
  ..addProduct('PAM-HANDY-ANDY', 'Handy Andy', 'Standard', 'unit', '0.00')
  ..addProduct('PAM-HANDY-ANDY-2', 'handy andy', 'Standard', 'box', '0.00')
  ..addProduct('ZIMNAX', 'Zimnax', 'Standard', 'unit', '1.00');

Finder segment(String sku, String label) => find.descendant(
  of: find.ancestor(of: find.textContaining(sku), matching: find.byType(Row)).first,
  matching: find.text(label),
);

void main() {
  testWidgets('an admin deletes the duplicates they mark, keeping the rest', (tester) async {
    final backend = backendWithDuplicates()..productStock['product-3'] = 6;
    await pumpSnackify(tester, signedIn: true, backend: backend);
    await openSection(tester, 'Products');
    await press(tester, find.text('Duplicates'));

    expect(find.textContaining('1 group of products'), findsOneWidget);
    expect(find.text('Handy Andy — Standard — unit'), findsOneWidget);
    expect(find.textContaining('6 in stock'), findsOneWidget);
    expect(find.textContaining('Zimnax'), findsNothing);
    expect(find.text('Mark products to delete'), findsOneWidget);

    // Deleting every product of a group is not allowed.
    await press(tester, segment('HANDY_THICK', 'Delete'));
    await press(tester, segment('PAM-HANDY-ANDY ·', 'Delete'));
    expect(find.text('Keep at least one product in each group.'), findsNothing); // 3rd kept
    await press(tester, segment('HANDY_THICK', 'Keep'));

    expect(find.textContaining('Replaced by'), findsNothing); // two kept: a choice instead
    expect(find.text('Products deleted here are replaced by'), findsOneWidget);
    await press(tester, find.text('Delete 1 product'));
    expect(find.text('Delete 1 product?'), findsOneWidget);
    expect(
      find.textContaining('PAM-HANDY-ANDY) → kept: Handy Andy — Lavender — 750'),
      findsOneWidget,
    );
    await press(
      tester,
      find.descendant(of: find.byType(AlertDialog), matching: find.text('Delete')),
    );

    expect(find.text('Deleted 1 product.'), findsOneWidget);
    expect(backend.products.where((p) => p['isActive'] == false).map((p) => p['sku']), [
      'PAM-HANDY-ANDY',
    ]);
    // The product with stock is still listed: it cannot be deleted.
    expect(find.textContaining('6 in stock'), findsOneWidget);
  });

  testWidgets('only admins see the duplicates button', (tester) async {
    await pumpSnackify(tester, signedIn: true, backend: backendWithDuplicates(role: 'storekeeper'));
    await openSection(tester, 'Products');
    expect(find.text('Duplicates'), findsNothing);
  });
}
