import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers/receipt_steps.dart';
import 'helpers/test_app.dart';
import 'orders_test.dart' show confirmWith, openOrder;

// Orders from Pamusika: the Head Office matches Pamusika's product names once, the order then
// waits for review like any other, and approving it sends the bill back to Pamusika.

const oil = 'Cooking Oil — Plain — 2L';

FakeBackend backendFor(String role) => FakeBackend(role: role)
  ..addProduct('OIL-2L', 'Cooking Oil', 'Plain', '2L', '4.00')
  ..addPamusikaOrder('Samah Valley', [('Cooking oil 2L', 3, 'each', 4.5)]);

void main() {
  testWidgets('finance matches a Pamusika product, approves the order, and the bill goes back', (
    tester,
  ) async {
    final backend = backendFor('accounts')..pamusikaOnline = false;
    await pumpSnackify(tester, signedIn: true, backend: backend);
    await openSection(tester, 'Orders');
    await press(tester, find.text('From Pamusika'));

    // Pamusika is down: the screen says so, and checking again says so too.
    expect(find.text('Pamusika could not be reached. Snackify will try again.'), findsOneWidget);
    backend.pamusikaOnline = true;
    await press(tester, find.byTooltip('Check for new orders'));
    expect(find.text('Checked Pamusika for new orders.'), findsOneWidget);
    expect(find.text('Cooking oil 2L'), findsOneWidget);
    expect(find.text('Unit: each · 1 waiting order'), findsOneWidget);
    expect(find.textContaining('To match: 3 each Cooking oil 2L'), findsOneWidget);

    await press(tester, find.text('Match'));
    await press(tester, find.text('Choose product'));
    await tester.tap(find.textContaining('Cooking Oil').last);
    await tester.pumpAndSettle();
    await press(
      tester,
      find.descendant(of: find.byType(AlertDialog), matching: find.text('Match')),
    );
    expect(
      find.textContaining('New order ORD000001 now waits for review in Orders.'),
      findsOneWidget,
    );
    expect(find.text('Every product Pamusika ordered is matched.'), findsOneWidget);
    expect(backend.pamusikaMatches.keys, ['cooking oil 2l|each']);

    await tester.pageBack();
    await tester.pumpAndSettle();
    await openOrder(tester, 'ORD000001');
    expect(find.text('From Pamusika: Samah Valley'), findsOneWidget);
    expect(find.textContaining("sent to Pamusika as Samah Valley's bill"), findsOneWidget);

    await press(tester, find.text('Set actual prices'));
    await tester.enterText(find.widgetWithText(TextFormField, 'Actual price each (USD)'), '4.40');
    await press(tester, find.text('Save prices'));
    await press(tester, find.text('Approve'));
    await confirmWith(tester, 'Approve');

    expect(find.text('Bill of USD 13.20 sent to Pamusika.'), findsOneWidget);
    expect(backend.pamusikaBills, [('pam-1', '13.20')]);
    expect(find.text('Send bill again'), findsNothing);
  });

  testWidgets('a bill Pamusika did not take can be sent again from the order', (tester) async {
    final backend = backendFor('accounts');
    await pumpSnackify(tester, signedIn: true, backend: backend);
    await openSection(tester, 'Orders');
    await press(tester, find.text('From Pamusika'));
    await press(tester, find.byTooltip('Check for new orders'));
    await press(tester, find.text('Match'));
    await press(tester, find.text('Choose product'));
    await tester.tap(find.textContaining('Cooking Oil').last);
    await tester.pumpAndSettle();
    await press(
      tester,
      find.descendant(of: find.byType(AlertDialog), matching: find.text('Match')),
    );
    await tester.pageBack();
    await tester.pumpAndSettle();
    await openOrder(tester, 'ORD000001');
    await press(tester, find.text('Set actual prices'));
    await tester.enterText(find.widgetWithText(TextFormField, 'Actual price each (USD)'), '4.40');
    await press(tester, find.text('Save prices'));

    backend.pamusikaOnline = false;
    await press(tester, find.text('Approve'));
    await confirmWith(tester, 'Approve');
    expect(find.textContaining('Bill not sent yet: Pamusika could not be reached'), findsOneWidget);

    backend.pamusikaOnline = true;
    await press(tester, find.text('Send bill again'));
    expect(find.text('Sent the bill for ORD000001 to Pamusika.'), findsOneWidget);
    expect(find.text('Bill of USD 13.20 sent to Pamusika.'), findsOneWidget);
    expect(backend.pamusikaBills, hasLength(1));
  });

  testWidgets('only Head Office staff who price orders see Pamusika', (tester) async {
    await pumpSnackify(tester, signedIn: true, backend: backendFor('salesperson'));
    await openSection(tester, 'Orders');
    expect(find.text('From Pamusika'), findsNothing);
  });
}
