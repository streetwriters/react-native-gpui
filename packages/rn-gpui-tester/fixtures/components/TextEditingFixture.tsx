import React, { useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';

const group = (value: string) =>
  value.replace(/\D/gu, '').replace(/\B(?=(\d{3})+$)/gu, ',');

function TextEditingFixture() {
  const [upper, setUpper] = useState('');
  const [grouped, setGrouped] = useState('');
  const [message, setMessage] = useState('');
  const [replaced, setReplaced] = useState('ab');
  const [secure, setSecure] = useState(true);
  const [caret, setCaret] = useState('');
  const plain = useRef<React.ComponentRef<typeof TextInput>>(null);
  const [focused, setFocused] = useState('');
  const [height, setHeight] = useState(0);
  const [pressed, setPressed] = useState('none');
  return (
    <View style={styles.page}>
      <TextInput
        testID="edit-upper"
        value={upper}
        onChangeText={text => setUpper(text.toUpperCase())}
        style={styles.input}
      />
      <TextInput
        testID="edit-fixed"
        value="fixed"
        onChangeText={() => {}}
        style={styles.input}
      />
      <TextInput
        testID="edit-grouped"
        value={grouped}
        onChangeText={text => setGrouped(group(text))}
        style={styles.input}
      />
      <TextInput
        testID="edit-message"
        value={message}
        placeholder="Message"
        onChangeText={setMessage}
        submitBehavior="submit"
        onSubmitEditing={() => setMessage('')}
        style={styles.input}
      />
      <TextInput
        testID="edit-replaced"
        value={replaced}
        onChangeText={setReplaced}
        style={styles.input}
      />
      <Text testID="edit-replace" onPress={() => setReplaced('日本')}>
        replace
      </Text>
      <TextInput
        testID="edit-caret-hidden"
        caretHidden
        defaultValue="no caret"
        style={styles.input}
      />
      <TextInput
        testID="edit-read-only"
        readOnly
        defaultValue="read only"
        style={styles.input}
      />
      <TextInput
        ref={plain}
        testID="edit-plain"
        onSelectionChange={({ nativeEvent: { selection } }) =>
          setCaret(`${selection.start}-${selection.end}`)
        }
        style={styles.input}
      />
      <TextInput
        testID="edit-wrapped"
        multiline
        onSelectionChange={({ nativeEvent: { selection } }) =>
          setCaret(`${selection.start}-${selection.end}`)
        }
        onContentSizeChange={({ nativeEvent: { contentSize } }) =>
          setHeight(Math.round(contentSize.height))
        }
        style={styles.wrapped}
      />
      <Text testID="edit-caret">{caret}</Text>
      <Text
        testID="edit-select"
        onPress={() => {
          TextInput.State.focusTextInput(plain.current!);
          plain.current?.setSelection(1, 3);
        }}
      >
        select
      </Text>
      <Text
        testID="edit-focused"
        onPress={() => {
          const input = TextInput.State.currentlyFocusedInput();
          setFocused(input === plain.current ? 'plain' : 'other');
        }}
      >
        {`focused ${focused}`}
      </Text>
      <Text testID="edit-height">{String(height)}</Text>
      <Text testID="edit-blank-lines" style={styles.blank}>
        {'a\n\nb'}
      </Text>
      <Text testID="edit-link-text" onPress={() => setPressed('paragraph')}>
        Read the{' '}
        <Text
          testID="edit-link"
          onPress={() => setPressed('link')}
          style={styles.link}
        >
          terms and conditions of everything
        </Text>
      </Text>
      <Text testID="edit-pressed">{pressed}</Text>
      <TextInput
        testID="edit-secure"
        secureTextEntry={secure}
        style={styles.input}
      />
      <TextInput
        testID="edit-secure-other"
        secureTextEntry
        style={styles.input}
      />
      <Text testID="edit-secure-toggle" onPress={() => setSecure(on => !on)}>
        toggle
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  link: {
    textDecorationLine: 'underline',
    textDecorationColor: '#ff0000',
    textDecorationStyle: 'wavy',
  },
  page: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    alignContent: 'flex-start',
    padding: 24,
    gap: 8,
    backgroundColor: '#fff',
  },
  input: {
    width: 200,
    height: 32,
    paddingHorizontal: 6,
    borderWidth: 1,
    borderColor: '#999',
    fontSize: 16,
  },
  wrapped: {
    width: 120,
    height: 110,
    borderWidth: 1,
    borderColor: '#999',
    fontSize: 16,
  },
  blank: { fontSize: 16, alignSelf: 'flex-start' },
});

export default TextEditingFixture;
